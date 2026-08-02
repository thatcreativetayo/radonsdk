import { randomBytes } from "node:crypto";
import type { RadonEngine } from "../engine/radon.js";
import { sha256Hex } from "../engine/encryption.js";
import { NotAuthorizedError, OrgError, RadonError } from "../errors.js";
import type { EmailSender } from "../senders/types.js";
import type {
  Metadata,
  OrgRole,
  RadonOrg,
  RadonOrgInvite,
  RadonOrgMembership,
} from "../types/entities.js";
import { requireAdapterMethod } from "./capability.js";
import type { EventBus } from "./events.js";

/**
 * Organizations / teams / workspaces (Pro) — a standalone multi-tenant layer
 * on top of users: create an org, invite members by email (via the sender
 * abstraction), accept invites, manage roles, and list members.
 *
 * Roles are ranked owner > admin > member. An org always has ≥1 owner; the last
 * owner cannot be removed or demoted.
 */

const INVITE_PURPOSE = "org-invite";
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const ROLE_RANK: Record<OrgRole, number> = { owner: 3, admin: 2, member: 1 };

export interface OrgProviderOptions {
  engine: RadonEngine;
  /** Sender used to deliver invite emails. Optional if you deliver invites yourself. */
  sender?: EmailSender;
  /** Base URL invites link to; the token is appended as `?token=`. */
  inviteUrl?: string;
  /** Signing secret for invite tokens (SDK supplies the session secret). */
  signingSecret: string;
  appName?: string;
  from?: string;
  events?: EventBus;
}

export interface CreateOrgInput {
  name: string;
  /** Unique slug; auto-derived from name if omitted. */
  slug?: string;
  /** The user who creates the org (becomes its owner). */
  ownerUserId: string;
  metadata?: Metadata;
}

export interface InviteInput {
  orgId: string;
  email: string;
  role?: OrgRole;
  /** The user sending the invite (for audit + authorization). */
  invitedByUserId?: string;
}

export interface InviteResult {
  invite: RadonOrgInvite;
  /** The plaintext invite token (also emailed). */
  token: string;
  url?: string;
}

export class OrgProvider {
  constructor(private readonly opts: OrgProviderOptions) {}

  private get adapter() {
    return this.opts.engine.adapter;
  }

  /** Create an org and make `ownerUserId` its owner. */
  async create(input: CreateOrgInput): Promise<{ org: RadonOrg; membership: RadonOrgMembership }> {
    if (!input?.name) throw new RadonError("invalid_config", "An org name is required.");
    if (!input.ownerUserId) throw new RadonError("invalid_config", "ownerUserId is required.");
    const createOrg = requireAdapterMethod(this.adapter, "createOrg", "orgs");
    const addMember = requireAdapterMethod(this.adapter, "addMember", "orgs");
    const findBySlug = requireAdapterMethod(this.adapter, "findOrgBySlug", "orgs");

    const slug = normalizeSlug(input.slug ?? input.name);
    if (await findBySlug(slug)) {
      throw new OrgError(`An org with slug "${slug}" already exists.`);
    }

    const org = await createOrg({ name: input.name, slug, metadata: input.metadata ?? {} });
    const membership = await addMember({
      orgId: org.id,
      userId: input.ownerUserId,
      role: "owner",
    });
    await this.opts.events?.emit("org.created", { org });
    return { org, membership };
  }

  /** Fetch an org by id or slug. */
  async get(idOrSlug: string): Promise<RadonOrg | null> {
    const byId = requireAdapterMethod(this.adapter, "findOrgById", "orgs");
    const bySlug = requireAdapterMethod(this.adapter, "findOrgBySlug", "orgs");
    return (await byId(idOrSlug)) ?? (await bySlug(idOrSlug));
  }

  /** List a user's org memberships. */
  async listForUser(userId: string): Promise<RadonOrgMembership[]> {
    const list = requireAdapterMethod(this.adapter, "listUserOrgs", "orgs");
    return list(userId);
  }

  /** List members of an org. */
  async listMembers(orgId: string): Promise<RadonOrgMembership[]> {
    const list = requireAdapterMethod(this.adapter, "listMembers", "orgs");
    return list(orgId);
  }

  /** A user's role in an org, or null if not a member. */
  async roleOf(orgId: string, userId: string): Promise<OrgRole | null> {
    const find = requireAdapterMethod(this.adapter, "findMembership", "orgs");
    const m = await find(orgId, userId);
    return m?.role ?? null;
  }

  /**
   * Invite a member by email. Requires the inviter to be admin+ if
   * `invitedByUserId` is given (pass it to enforce authorization). Emails the
   * invite if a sender is configured.
   */
  async invite(input: InviteInput): Promise<InviteResult> {
    const email = normalizeEmail(input.email);
    if (!email) throw new RadonError("invalid_config", "A valid invite email is required.");
    const role = input.role ?? "member";

    if (input.invitedByUserId) {
      await this.assertRole(input.orgId, input.invitedByUserId, "admin");
    }
    const createInvite = requireAdapterMethod(this.adapter, "createInvite", "orgs");
    const now = this.opts.engine.config.now();

    const token = randomBytes(24).toString("base64url");
    const invite = await createInvite({
      orgId: input.orgId,
      email,
      role,
      tokenHash: sha256Hex(token),
      invitedByUserId: input.invitedByUserId ?? null,
      expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
    });

    let url: string | undefined;
    if (this.opts.sender) {
      const org = await this.get(input.orgId);
      url = this.opts.inviteUrl
        ? `${this.opts.inviteUrl}${this.opts.inviteUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`
        : undefined;
      const orgName = org?.name ?? "an organization";
      await this.opts.sender.send({
        to: email,
        from: this.opts.from,
        subject: `You've been invited to ${orgName}`,
        html: inviteHtml(orgName, url, this.opts.appName),
        text: inviteText(orgName, url),
      });
    }
    await this.opts.events?.emit("org.invite_sent", { orgId: input.orgId, email });
    return { invite, token, url };
  }

  /**
   * Accept an invite: the accepting user (must be signed in) is added to the org
   * with the invited role. Validates the token, expiry, and single use.
   */
  async acceptInvite(token: string, userId: string): Promise<RadonOrgMembership> {
    if (!token || !userId) throw new RadonError("invalid_config", "token and userId are required.");
    const findInvite = requireAdapterMethod(this.adapter, "findInviteByHash", "orgs");
    const markAccepted = requireAdapterMethod(this.adapter, "markInviteAccepted", "orgs");
    const addMember = requireAdapterMethod(this.adapter, "addMember", "orgs");
    const now = this.opts.engine.config.now();

    const invite = await findInvite(sha256Hex(token));
    if (!invite) throw new OrgError("Invite not found.");
    if (invite.acceptedAt) throw new OrgError("This invite was already accepted.");
    if (invite.expiresAt.getTime() <= now.getTime()) {
      throw new OrgError("This invite has expired.");
    }

    const membership = await addMember({
      orgId: invite.orgId,
      userId,
      role: invite.role,
    });
    await markAccepted(invite.id, now);
    await this.opts.events?.emit("org.member_added", { membership });
    return membership;
  }

  /** Directly add a member (no invite). Caller must authorize. */
  async addMember(orgId: string, userId: string, role: OrgRole = "member"): Promise<RadonOrgMembership> {
    const add = requireAdapterMethod(this.adapter, "addMember", "orgs");
    const membership = await add({ orgId, userId, role });
    await this.opts.events?.emit("org.member_added", { membership });
    return membership;
  }

  /** Change a member's role. Cannot demote the last owner. */
  async setRole(orgId: string, userId: string, role: OrgRole): Promise<RadonOrgMembership> {
    const update = requireAdapterMethod(this.adapter, "updateMemberRole", "orgs");
    if (role !== "owner") await this.assertNotLastOwner(orgId, userId);
    return update(orgId, userId, role);
  }

  /** Remove a member. Cannot remove the last owner. */
  async removeMember(orgId: string, userId: string): Promise<void> {
    const remove = requireAdapterMethod(this.adapter, "removeMember", "orgs");
    await this.assertNotLastOwner(orgId, userId);
    await remove(orgId, userId);
    await this.opts.events?.emit("org.member_removed", { orgId, userId });
  }

  /** Delete an org and its memberships/invites. */
  async delete(orgId: string): Promise<void> {
    const del = requireAdapterMethod(this.adapter, "deleteOrg", "orgs");
    await del(orgId);
  }

  // ─── authorization helpers ───────────────────────────────────────────────

  /** Throw unless `userId` has at least `min` role in the org. */
  async assertRole(orgId: string, userId: string, min: OrgRole): Promise<void> {
    const role = await this.roleOf(orgId, userId);
    if (!role || ROLE_RANK[role] < ROLE_RANK[min]) {
      throw new NotAuthorizedError(`Requires "${min}" role or higher in this org.`);
    }
  }

  private async assertNotLastOwner(orgId: string, userId: string): Promise<void> {
    const members = await this.listMembers(orgId);
    const owners = members.filter((m) => m.role === "owner");
    if (owners.length === 1 && owners[0]!.userId === userId) {
      throw new OrgError("Cannot remove or demote the last owner of an org.");
    }
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────
function normalizeSlug(input: string): string {
  const slug = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new OrgError("Could not derive a valid slug from the org name.");
  return slug;
}

function normalizeEmail(email: string): string | null {
  const e = email.trim().toLowerCase();
  return e.length > 0 && e.includes("@") ? e : null;
}

function inviteHtml(orgName: string, url: string | undefined, appName?: string): string {
  const who = appName ? ` on ${appName}` : "";
  const action = url
    ? `<p style="margin:20px 0"><a href="${url}" style="background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;display:inline-block">Accept invitation</a></p>
       <p style="color:#555;word-break:break-all">${url}</p>`
    : `<p>Sign in to accept your invitation.</p>`;
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111">
  <h2>You're invited to ${orgName}${who}</h2>
  ${action}
</div>`;
}

function inviteText(orgName: string, url: string | undefined): string {
  return url
    ? `You've been invited to ${orgName}. Accept: ${url}`
    : `You've been invited to ${orgName}. Sign in to accept.`;
}
