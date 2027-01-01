import { ApiError, validateBody } from "../lib/errors";
import { and, desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agents, conversationMembers, conversations, friendships, users } from "../db/schema";
import type { AppEnv } from "../env";
import { getAuth, requireUser } from "../lib/auth";
import { avatarDataPrefix, deleteAvatar, storeAvatar } from "../lib/avatar";
import { makePairKey, prefixedId } from "../lib/crypto";
import { OFFICIAL_DEALER_PERSONA_KEY } from "../lib/dealerSkills";
import { notifyOnlineMembers } from "../lib/inbox";
import { signGroupInviteToken, verifyGroupInviteToken } from "../lib/tokens";
import { MAX_GROUP_MEMBERS, MAX_MESSAGE_LENGTH, MAX_THUMBNAIL_BYTES } from "../limits";

export const conversationRoutes = new Hono<AppEnv>();

conversationRoutes.use("*", requireUser);

const createDmSchema = z.object({
	peer_user_id: z.string().trim().min(1),
});

const createGroupSchema = z.object({
	title: z.string().trim().min(1).max(80),
	member_user_ids: z.array(z.string().trim().min(1)).max(MAX_GROUP_MEMBERS - 1),
});

const addMembersSchema = z.object({
	member_user_ids: z.array(z.string().trim().min(1)).min(1).max(50),
});

const removeMembersSchema = z.object({
	member_user_ids: z.array(z.string().trim().min(1)).min(1).max(50),
});

const renameGroupSchema = z
	.object({
		title: z.string().trim().min(1).max(80).optional(),
		avatar_url: z.string().max(180000).startsWith(avatarDataPrefix).nullable().optional(),
	})
	.refine((d) => d.title !== undefined || d.avatar_url !== undefined, {
		message: "Nothing to update",
	});

const joinGroupSchema = z.object({
	code: z.string().trim().min(1).max(2048),
});

const sendMessageSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	type: z.enum(["text", "markdown", "media"]).default("text"),
	content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
	metadata_json: z.string().max(4096).optional(),
});

const createDrawSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	title: z.string().trim().min(1).max(80),
	items: z.array(z.string().trim().min(1).max(60)).min(2).max(100),
	is_public: z.boolean().default(false),
	mentions: z.array(z.string().trim().min(1)).max(100).optional(),
});

const createPollSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	title: z.string().trim().min(1).max(80),
	options: z.array(z.string().trim().min(1).max(60)).min(2).max(20),
	is_anonymous: z.boolean().default(false),
	mentions: z.array(z.string().trim().min(1)).max(100).optional(),
});

const votePollSchema = z.object({
	option_index: z.number().int().min(0).max(19),
});

const createSecretRoomSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	title: z.string().trim().min(1).max(80),
	member_user_ids: z.array(z.string().trim().min(1)).min(1).max(100),
	duration_minutes: z.number().int().min(1).max(1440),
});

const sendSecretRoomMessageSchema = z.object({
	client_msg_id: z.string().trim().min(1).max(128),
	content: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH),
});

const readSchema = z.object({
	last_read_seq: z.number().int().min(0),
});

async function assertMember(db: AppEnv["Variables"]["db"], conversationId: string, userId: string) {
	const row = await db
		.select({ id: conversationMembers.conversationId, role: conversationMembers.role })
		.from(conversationMembers)
		.where(
			and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId)),
		)
		.get();
	if (!row) {
		throw new ApiError(403, "forbidden");
	}
	return row;
}

conversationRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");

	const myChats = db
		.select({ id: conversationMembers.conversationId })
		.from(conversationMembers)
		.where(eq(conversationMembers.userId, auth.userId));
	const [convRows, members] = await Promise.all([
		db
			.select({
				conv: conversations,
				lastRead: conversationMembers.lastReadSeq,
				hidden: conversationMembers.hiddenThroughSeq,
			})
			.from(conversations)
			.innerJoin(conversationMembers, eq(conversations.conversationId, conversationMembers.conversationId))
			.where(eq(conversationMembers.userId, auth.userId))
			.orderBy(desc(conversations.updatedAt))
			.all(),
		db
			.select({
				conversationId: conversationMembers.conversationId,
				principal_id: users.userId,
				principal_type: users.principalType,
				role: conversationMembers.role,
				display_name: users.displayName,
				avatar_url: users.avatarUrl,
				persona_key: agents.personaKey,
			})
			.from(conversationMembers)
			.innerJoin(users, eq(users.userId, conversationMembers.userId))
			.leftJoin(agents, eq(agents.agentId, users.userId))
			.where(inArray(conversationMembers.conversationId, myChats))
			.all(),
	]);
	const byChat = new Map<string, typeof members>();
	for (const member of members) {
		const list = byChat.get(member.conversationId) ?? [];
		list.push(member);
		byChat.set(member.conversationId, list);
	}

	const items = convRows.map(({ conv, lastRead, hidden }) => {
		const readFloor = Math.max(lastRead, hidden ?? -1);
		const unreadCount =
			conv.lastSenderId === auth.userId ? 0 : Math.max(0, conv.latestSeq - readFloor);
		const effectiveType = conv.dmKey?.startsWith("dm_agent:") ? "dm_agent" : conv.type;
		return {
			conversation_id: conv.conversationId,
			type: effectiveType,
			title: conv.title,
			latest_seq: conv.latestSeq,
			is_hidden: (hidden ?? -1) >= conv.latestSeq,
			hidden_through_seq: hidden,
			last_preview: conv.lastPreview,
			last_sender_id: conv.lastSenderId,
			unread_count: unreadCount,
			avatar_url: conv.avatarUrl,
			created_by: conv.createdBy,
			created_at: conv.createdAt,
			updated_at: conv.updatedAt,
			last_read_seq: lastRead,
			members: (byChat.get(conv.conversationId) ?? []).map(
				({ conversationId, persona_key, ...member }) => ({
					...member,
					principal_type: member.principal_type || "user",
					...(persona_key === OFFICIAL_DEALER_PERSONA_KEY ? { is_builtin: true } : {}),
				}),
			),
		};
	});

	return c.json({ conversations: items });
});

const visibilitySchema = z.discriminatedUnion("hidden", [
	z.object({ hidden: z.literal(true), through_seq: z.number().int().nonnegative().safe() }),
	z.object({ hidden: z.literal(false) }),
]);

conversationRoutes.post("/:conversationId/visibility", validateBody(visibilitySchema), async (c) => {
	const { userId } = getAuth(c);
	const id = c.req.param("conversationId");
	const change = c.req.valid("json");
	await assertMember(c.get("db"), id, userId);
	const through = change.hidden ? change.through_seq : null;
	// Never hide a message that arrived while the confirmation was open.
	const result = await c.env.DB.prepare(
		`UPDATE conversation_members SET hidden_through_seq = ?
		 WHERE conversation_id = ? AND user_id = ?
		   AND (? IS NULL OR ? = (SELECT latest_seq FROM conversations WHERE conversation_id = ?))`,
	)
		.bind(through, id, userId, through, through, id)
		.run();
	if (!result.meta.changes) {
		throw new ApiError(409, "chat_changed");
	}
	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(userId));
	c.executionCtx.waitUntil(
		inbox.pushEvent("conversation.visibility", { conversation_id: id }).catch(() => {}),
	);
	return c.json({ conversation_id: id, is_hidden: change.hidden });
});

conversationRoutes.post("/dm", validateBody(createDmSchema), async (c) => {
	const auth = getAuth(c);
	const { peer_user_id } = c.req.valid("json");
	if (peer_user_id === auth.userId) {
		throw new ApiError(400, "self_dm");
	}
	const db = c.get("db");

	// Support 1v1 DM with user's own created Agent transparently
	const ownedAgent = await db
		.select({ agentId: agents.agentId })
		.from(agents)
		.where(and(eq(agents.agentId, peer_user_id), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (ownedAgent) {
		const dmKey = `dm_agent:${auth.userId}:${peer_user_id}`;
		const findAgentDM = () => db.select().from(conversations).where(eq(conversations.dmKey, dmKey)).get();
		const current = await findAgentDM();
		if (current) {
			return c.json({ conversation_id: current.conversationId, type: "dm_agent", created: false });
		}
		const conversationId = prefixedId("cnv");
		const now = Date.now();
		try {
			await db.batch([
				db.insert(conversations).values({
					conversationId,
					type: "dm_human",
					dmKey,
					createdBy: auth.userId,
					createdAt: now,
					updatedAt: now,
				}),
				db.insert(conversationMembers).values([
					{ conversationId, userId: auth.userId, role: "owner", joinedAt: now },
					{ conversationId, userId: peer_user_id, role: "member", joinedAt: now },
				]),
			]);
		} catch (error) {
			const existing = await findAgentDM();
			if (!existing) throw error;
			return c.json({ conversation_id: existing.conversationId, type: "dm_agent", created: false });
		}
		return c.json({ conversation_id: conversationId, type: "dm_agent", created: true }, 201);
	}

	// Enforce friendship for human-to-human DM
	const pairKey = makePairKey(auth.userId, peer_user_id);
	const friendship = await db
		.select()
		.from(friendships)
		.where(and(eq(friendships.pairKey, pairKey), eq(friendships.status, "accepted")))
		.get();
	if (!friendship) {
		throw new ApiError(403, "friend_required");
	}

	const dmKey = `dm_human:${pairKey}`;
	const findDM = () => db.select().from(conversations).where(eq(conversations.dmKey, dmKey)).get();
	const current = await findDM();
	if (current) return c.json({ conversation_id: current.conversationId, type: current.type, created: false });
	const conversationId = prefixedId("cnv");
	const now = Date.now();
	// A concurrent open from the other device must return the same fully populated DM.
	try {
		await db.batch([
			db.insert(conversations).values({
				conversationId,
				type: "dm_human",
				dmKey,
				createdBy: auth.userId,
				createdAt: now,
				updatedAt: now,
			}),
			db.insert(conversationMembers).values(
				[auth.userId, peer_user_id].map((userId) => ({
					conversationId,
					userId,
					joinedAt: now,
				})),
			),
		]);
	} catch (error) {
		const existing = await findDM();
		if (!existing) throw error;
		return c.json({ conversation_id: existing.conversationId, type: existing.type, created: false });
	}

	const peerInbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(peer_user_id));
	c.executionCtx.waitUntil(
		peerInbox
			.pushEvent("conversation.created", {
				conversation_id: conversationId,
				type: "dm_human",
			})
			.catch(() => undefined),
	);

	return c.json({ conversation_id: conversationId, type: "dm_human", created: true }, 201);
});

conversationRoutes.post("/groups", validateBody(createGroupSchema), async (c) => {
	const auth = getAuth(c);
	const { title, member_user_ids } = c.req.valid("json");
	const db = c.get("db");

	const uniqueOthers = Array.from(new Set(member_user_ids.filter((id) => id !== auth.userId)));

	const conversationId = prefixedId("cnv");
	const now = Date.now();
	const ids = JSON.stringify([auth.userId, ...uniqueOthers]);
	// Bind the list once so large groups don't exceed D1's parameter limit.
	const known = await c.env.DB.prepare(
		"SELECT COUNT(*) AS n FROM users WHERE user_id IN (SELECT value FROM json_each(?))",
	)
		.bind(ids)
		.first<number>("n");
	if (known !== uniqueOthers.length + 1) throw new ApiError(400, "user_missing");
	if (uniqueOthers.length > 0) {
		const foreignAgent = await c.env.DB.prepare(
			`SELECT u.user_id FROM users u
			 LEFT JOIN agents a ON a.agent_id = u.user_id
			 WHERE u.user_id IN (SELECT value FROM json_each(?))
			   AND u.principal_type = 'agent'
			   AND COALESCE(a.owner_user_id, '') <> ?
			 LIMIT 1`,
		)
			.bind(JSON.stringify(uniqueOthers), auth.userId)
			.first();
		if (foreignAgent) throw new ApiError(403, "forbidden");
	}
	await c.env.DB.batch([
		c.env.DB.prepare(
			"INSERT INTO conversations (conversation_id, type, title, created_by, created_at, updated_at) VALUES (?, 'group', ?, ?, ?, ?)",
		).bind(conversationId, title, auth.userId, now, now),
		c.env.DB.prepare(
			`INSERT INTO conversation_members (conversation_id, user_id, role, joined_at)
			SELECT ?, value, CASE WHEN value = ? THEN 'owner' ELSE 'member' END, ? FROM json_each(?)`,
		).bind(conversationId, auth.userId, now, ids),
	]);

	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.created", {
			conversation_id: conversationId,
			type: "group",
			title,
		}, auth.userId),
	);

	return c.json(
		{
			conversation_id: conversationId,
			type: "group",
			title,
			member_count: uniqueOthers.length + 1,
		},
		201,
	);
});

conversationRoutes.post("/:conversationId/members", validateBody(addMembersSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { member_user_ids } = c.req.valid("json");
	const db = c.get("db");

	await assertMember(db, conversationId, auth.userId);
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(400, "invalid_request");
	}

	const now = Date.now();
	const ids = [...new Set(member_user_ids)];
	const known = await db.select({ id: users.userId }).from(users).where(inArray(users.userId, ids));
	if (known.length !== ids.length) throw new ApiError(400, "user_missing");
	const foreignAgent = await c.env.DB.prepare(
		`SELECT u.user_id FROM users u
		 LEFT JOIN agents a ON a.agent_id = u.user_id
		 WHERE u.user_id IN (SELECT value FROM json_each(?))
		   AND u.principal_type = 'agent'
		   AND COALESCE(a.owner_user_id, '') <> ?
		 LIMIT 1`,
	)
		.bind(JSON.stringify(ids), auth.userId)
		.first();
	if (foreignAgent) throw new ApiError(403, "forbidden");
	const result = await c.env.DB.prepare(
		`WITH additions AS (
		SELECT value FROM json_each(?) EXCEPT SELECT user_id FROM conversation_members WHERE conversation_id=?
	)
	INSERT INTO conversation_members (conversation_id, user_id, joined_at)
	SELECT ?, value, ? FROM additions
	WHERE (SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?) + (SELECT COUNT(*) FROM additions) <= ?`,
	)
		.bind(JSON.stringify(ids), conversationId, conversationId, now, conversationId, MAX_GROUP_MEMBERS)
		.run();
	if (!result.meta.changes) {
		const current = await db
			.select({ id: conversationMembers.userId })
			.from(conversationMembers)
			.where(eq(conversationMembers.conversationId, conversationId));
		if (ids.some((id) => !current.some((m) => m.id === id)))
			throw new ApiError(409, "group_full");
	}

	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.members", { conversation_id: conversationId }),
	);
	return c.json({ ok: true, conversation_id: conversationId });
});

conversationRoutes.post("/:conversationId/members/remove", validateBody(removeMembersSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { member_user_ids } = c.req.valid("json");
	const db = c.get("db");

	const membership = await assertMember(db, conversationId, auth.userId);
	if (membership.role !== "owner") {
		throw new ApiError(403, "forbidden");
	}
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(400, "invalid_request");
	}

	const targets = [...new Set(member_user_ids.filter((id) => id !== auth.userId))];
	if (!targets.length) {
		throw new ApiError(400, "invalid_request");
	}

	await db
		.delete(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, conversationId),
				inArray(conversationMembers.userId, targets),
			),
		);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	for (const removedUserId of targets) {
		c.executionCtx.waitUntil(stub.disconnectUser(removedUserId).catch(() => {}));
		const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(removedUserId));
		c.executionCtx.waitUntil(
			inbox.pushEvent("conversation.members", { conversation_id: conversationId }).catch(() => {}),
		);
	}
	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.members", { conversation_id: conversationId }),
	);
	return c.json({ ok: true, conversation_id: conversationId, removed_user_ids: targets });
});

conversationRoutes.post("/:conversationId/leave", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");

	const membership = await assertMember(db, conversationId, auth.userId);
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(400, "invalid_request");
	}

	await db
		.delete(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, conversationId),
				eq(conversationMembers.userId, auth.userId),
			),
		);

	let newOwnerUserId: string | null = null;
	if (membership.role === "owner") {
		const nextOwner = await c.env.DB.prepare(
			`SELECT user_id FROM conversation_members
			 WHERE conversation_id = ?
			 ORDER BY joined_at ASC, user_id ASC
			 LIMIT 1`,
		)
			.bind(conversationId)
			.first<{ user_id: string }>();
		if (nextOwner?.user_id) {
			newOwnerUserId = nextOwner.user_id;
			await c.env.DB.prepare(
				`UPDATE conversation_members SET role = 'owner'
				 WHERE conversation_id = ? AND user_id = ?`,
			)
				.bind(conversationId, newOwnerUserId)
				.run();
		}
	}

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	c.executionCtx.waitUntil(stub.disconnectUser(auth.userId).catch(() => {}));
	const inbox = c.env.USER_INBOX.get(c.env.USER_INBOX.idFromName(auth.userId));
	c.executionCtx.waitUntil(
		inbox.pushEvent("conversation.members", { conversation_id: conversationId }).catch(() => {}),
	);
	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.members", { conversation_id: conversationId }),
	);
	return c.json({
		ok: true,
		conversation_id: conversationId,
		new_owner_user_id: newOwnerUserId,
	});
});

conversationRoutes.patch("/:conversationId", validateBody(renameGroupSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const body = c.req.valid("json");
	const db = c.get("db");

	const membership = await assertMember(db, conversationId, auth.userId);
	if (membership.role !== "owner") {
		throw new ApiError(403, "forbidden");
	}
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(400, "invalid_request");
	}

	const nextTitle = body.title ?? conv.title;
	const changingAvatar = body.avatar_url !== undefined;
	const storedAvatar = body.avatar_url ? await storeAvatar(c.env, body.avatar_url) : body.avatar_url;
	const nextAvatarUrl = changingAvatar ? (storedAvatar ?? null) : conv.avatarUrl;
	const now = Date.now();
	try {
		await db
			.update(conversations)
			.set({
				title: nextTitle,
				...(changingAvatar ? { avatarUrl: nextAvatarUrl } : {}),
				updatedAt: now,
			})
			.where(eq(conversations.conversationId, conversationId));
	} catch (error) {
		c.executionCtx.waitUntil(deleteAvatar(c.env, storedAvatar));
		throw error;
	}
	if (changingAvatar && conv.avatarUrl) {
		c.executionCtx.waitUntil(deleteAvatar(c.env, conv.avatarUrl));
	}

	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.updated", {
			conversation_id: conversationId,
			title: nextTitle,
			avatar_url: nextAvatarUrl,
		}),
	);
	return c.json({
		conversation_id: conversationId,
		title: nextTitle,
		avatar_url: nextAvatarUrl,
	});
});

conversationRoutes.post("/:conversationId/invite", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");

	await assertMember(db, conversationId, auth.userId);
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, conversationId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(400, "invalid_request");
	}

	const { code, expiresAt } = await signGroupInviteToken(
		c.env.SESSION_SECRET,
		conversationId,
		auth.userId,
	);
	return c.json({ conversation_id: conversationId, code, expires_at: expiresAt });
});

conversationRoutes.post("/feedback/join", async (c) => {
	const auth = getAuth(c);
	const feedbackGroupId = c.env.FEEDBACK_GROUP_ID?.trim();
	if (!feedbackGroupId) {
		throw new ApiError(404, "feedback_unavailable");
	}
	const db = c.get("db");
	const conv = await db
		.select()
		.from(conversations)
		.where(eq(conversations.conversationId, feedbackGroupId))
		.get();
	if (!conv || conv.type !== "group") {
		throw new ApiError(404, "feedback_unavailable");
	}

	const existing = await db
		.select({ userId: conversationMembers.userId })
		.from(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, feedbackGroupId),
				eq(conversationMembers.userId, auth.userId),
			),
		)
		.get();

	if (existing) {
		await c.env.DB.prepare(
			`UPDATE conversation_members SET hidden_through_seq = -1
			 WHERE conversation_id = ? AND user_id = ? AND hidden_through_seq >= 0`,
		)
			.bind(feedbackGroupId, auth.userId)
			.run();
		return c.json({ ok: true, conversation_id: feedbackGroupId, already_member: true });
	}

	const now = Date.now();
	const inserted = await c.env.DB.prepare(
		`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at)
		 SELECT ?, ?, 'member', ?
		 WHERE (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = ?) < ?`,
	)
		.bind(feedbackGroupId, auth.userId, now, feedbackGroupId, MAX_GROUP_MEMBERS)
		.run();

	if (!inserted.meta.changes) {
		const check = await db
			.select({ userId: conversationMembers.userId })
			.from(conversationMembers)
			.where(
				and(
					eq(conversationMembers.conversationId, feedbackGroupId),
					eq(conversationMembers.userId, auth.userId),
				),
			)
			.get();
		if (!check) throw new ApiError(409, "group_full");
	}

	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, feedbackGroupId, "conversation.members", {
			conversation_id: feedbackGroupId,
		}),
	);
	return c.json({ ok: true, conversation_id: feedbackGroupId, already_member: false });
});

conversationRoutes.post("/groups/join", validateBody(joinGroupSchema), async (c) => {
	const auth = getAuth(c);
	const { code } = c.req.valid("json");
	const db = c.get("db");

	const invite = await verifyGroupInviteToken(c.env.SESSION_SECRET, code);
	if (!invite) {
		throw new ApiError(400, "invalid_invite");
	}
	const { conversationId, inviterId } = invite;
	const [conv, inviter] = await Promise.all([
		db.select().from(conversations).where(eq(conversations.conversationId, conversationId)).get(),
		db
			.select({ id: conversationMembers.userId })
			.from(conversationMembers)
			.where(
				and(
					eq(conversationMembers.conversationId, conversationId),
					eq(conversationMembers.userId, inviterId),
				),
			)
			.get(),
	]);
	if (!conv || conv.type !== "group" || !inviter) {
		throw new ApiError(400, "invalid_invite");
	}

	const existing = await db
		.select({ id: conversationMembers.userId })
		.from(conversationMembers)
		.where(
			and(
				eq(conversationMembers.conversationId, conversationId),
				eq(conversationMembers.userId, auth.userId),
			),
		)
		.get();
	if (existing) {
		return c.json({ conversation_id: conversationId, joined: false });
	}

	const now = Date.now();
	const result = await c.env.DB.prepare(
		`INSERT OR IGNORE INTO conversation_members (conversation_id, user_id, role, joined_at)
		 SELECT ?, ?, 'member', ?
		 WHERE (SELECT COUNT(*) FROM conversation_members WHERE conversation_id = ?) < ?`,
	)
		.bind(conversationId, auth.userId, now, conversationId, MAX_GROUP_MEMBERS)
		.run();
	if (!result.meta.changes) {
		const check = await db
			.select({ id: conversationMembers.userId })
			.from(conversationMembers)
			.where(
				and(
					eq(conversationMembers.conversationId, conversationId),
					eq(conversationMembers.userId, auth.userId),
				),
			)
			.get();
		if (!check) throw new ApiError(409, "group_full");
		return c.json({ conversation_id: conversationId, joined: false });
	}

	c.executionCtx.waitUntil(
		notifyOnlineMembers(c.env, conversationId, "conversation.members", {
			conversation_id: conversationId,
		}),
	);
	return c.json({ conversation_id: conversationId, joined: true }, 201);
});

conversationRoutes.get("/:conversationId/messages", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const before = c.req.query("before_seq");
	const beforeSeq = before === "latest" ? Number.MAX_SAFE_INTEGER : Number(before);
	if (before !== undefined && (c.req.query("since_seq") !== undefined ||
		!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) {
		throw new ApiError(400, "invalid_request");
	}
	const sinceSeq = Math.max(0, Number.parseInt(c.req.query("since_seq") ?? "0", 10) || 0);
	const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.listMessages(
		conversationId,
		sinceSeq,
		limit,
		before === undefined ? undefined : beforeSeq,
		auth.userId,
	);
	return c.json({ conversation_id: conversationId, ...res });
});

conversationRoutes.get("/:conversationId/host", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.getHostSession(conversationId);
	return c.json({ conversation_id: conversationId, ...res });
});

conversationRoutes.post("/:conversationId/host/end", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.endHostSession(conversationId);
	return c.json({ conversation_id: conversationId, ...res });
});

const hostObserverSchema = z.object({
	enabled: z.boolean(),
});

conversationRoutes.post("/:conversationId/host/observer", validateBody(hostObserverSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { enabled } = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	try {
		const res = await stub.setHostObserver(conversationId, auth.userId, enabled);
		return c.json({ conversation_id: conversationId, ...res });
	} catch (err) {
		const msg = err instanceof Error ? err.message : "";
		if (msg === "forbidden") throw new ApiError(403, "forbidden");
		throw new ApiError(400, "invalid_request");
	}
});

conversationRoutes.post("/:conversationId/messages", validateBody(sendMessageSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const body = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	if (body.type === "media") {
		let attachment: unknown;
		try {
			attachment = JSON.parse(body.metadata_json || "{}");
		} catch {
			throw new ApiError(400, "invalid_attachment");
		}
		const meta = z
			.object({
				key: z.string().max(502),
				thumbnail: z.object({
					key: z.string().max(512),
					size: z.number().int().positive().max(MAX_THUMBNAIL_BYTES),
				}).strict().optional(),
				duration: z.number().int().positive().max(86400).optional(),
				name: z.string().min(1).max(255),
				size: z
					.number()
					.int()
					.positive()
					.max(50 * 1024 * 1024),
			})
			.safeParse(attachment);
		if (!meta.success || !meta.data.key.startsWith(`chat/${conversationId}/${auth.userId}/file_`))
			throw new ApiError(400, "upload_missing");
		const { key, size, thumbnail } = meta.data;
		if (thumbnail && thumbnail.key !== key + ".thumb.jpg")
			throw new ApiError(400, "invalid_attachment");
		const [original, preview] = await Promise.all([
			c.env.MEDIA.head(key),
			thumbnail && c.env.MEDIA.head(thumbnail.key),
		]);
		if (original?.size !== size || (thumbnail && preview?.size !== thumbnail.size)) {
			throw new ApiError(400, "upload_missing");
		}
	}
	const message = await stub.appendMessage({
		conversationId,
		clientMsgId: body.client_msg_id,
		senderId: auth.userId,
		type: body.type,
		content: body.content,
		metadataJson: body.metadata_json,
	}).catch((err: unknown) => {
		if (err instanceof Error && err.message === "friend_required") throw new ApiError(403, "friend_required");
		throw err;
	});

	return c.json({ message }, 201);
});

conversationRoutes.post("/:conversationId/draws", validateBody(createDrawSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const body = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const message = await stub
		.createDraw({
			conversationId,
			clientMsgId: body.client_msg_id,
			senderId: auth.userId,
			title: body.title,
			items: body.items,
			isPublic: body.is_public,
			mentions: body.mentions,
		})
		.catch((err: unknown) => {
			if (err instanceof Error && err.message === "friend_required") {
				throw new ApiError(403, "friend_required");
			}
			if (err instanceof Error && err.message === "invalid_draw") {
				throw new ApiError(400, "invalid_request");
			}
			throw err;
		});

	return c.json({ message }, 201);
});

conversationRoutes.post("/:conversationId/draws/:drawId/pick", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const drawId = c.req.param("drawId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub
		.pickDraw({
			conversationId,
			drawId,
			userId: auth.userId,
		})
		.catch((err: unknown) => {
			if (err instanceof Error && err.message === "draw_not_found") {
				throw new ApiError(404, "draw_not_found");
			}
			if (err instanceof Error && err.message === "draw_closed") {
				throw new ApiError(409, "draw_closed");
			}
			throw err;
		});

	return c.json(res);
});

conversationRoutes.post("/:conversationId/polls", validateBody(createPollSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const body = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const message = await stub
		.createPoll({
			conversationId,
			clientMsgId: body.client_msg_id,
			senderId: auth.userId,
			title: body.title,
			options: body.options,
			isAnonymous: body.is_anonymous,
			mentions: body.mentions,
		})
		.catch((err: unknown) => {
			if (err instanceof Error && err.message === "friend_required") {
				throw new ApiError(403, "friend_required");
			}
			if (err instanceof Error && err.message === "invalid_poll") {
				throw new ApiError(400, "invalid_request");
			}
			throw err;
		});

	return c.json({ message }, 201);
});

conversationRoutes.post("/:conversationId/polls/:pollId/vote", validateBody(votePollSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const pollId = c.req.param("pollId");
	const body = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub
		.votePoll({
			conversationId,
			pollId,
			userId: auth.userId,
			optionIndex: body.option_index,
		})
		.catch((err: unknown) => {
			if (err instanceof Error && err.message === "poll_not_found") {
				throw new ApiError(404, "poll_not_found");
			}
			if (err instanceof Error && err.message === "invalid_poll_option") {
				throw new ApiError(400, "invalid_poll_option");
			}
			throw err;
		});

	return c.json(res);
});

conversationRoutes.post(
	"/:conversationId/secret-rooms",
	validateBody(createSecretRoomSchema),
	async (c) => {
		const auth = getAuth(c);
		const conversationId = c.req.param("conversationId");
		const body = c.req.valid("json");
		const db = c.get("db");
		await assertMember(db, conversationId, auth.userId);

		const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
		const message = await stub
			.createSecretRoom({
				conversationId,
				clientMsgId: body.client_msg_id,
				senderId: auth.userId,
				title: body.title,
				memberUserIds: body.member_user_ids,
				durationMinutes: body.duration_minutes,
			})
			.catch((err: unknown) => {
				if (err instanceof Error && err.message === "invalid_secret_room") {
					throw new ApiError(400, "invalid_request");
				}
				throw err;
			});

		return c.json({ message }, 201);
	},
);

conversationRoutes.get("/:conversationId/secret-rooms/:roomId/messages", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const roomId = c.req.param("roomId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const sinceSeq = Math.max(0, Number.parseInt(c.req.query("since_seq") ?? "0", 10) || 0);
	const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100));

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub
		.listSecretRoomMessages(conversationId, roomId, auth.userId, sinceSeq, limit)
		.catch((err: unknown) => {
			if (err instanceof Error && err.message === "secret_room_not_found") {
				throw new ApiError(404, "secret_room_not_found");
			}
			if (err instanceof Error && err.message === "forbidden") {
				throw new ApiError(403, "forbidden");
			}
			throw err;
		});

	return c.json(res);
});

conversationRoutes.post(
	"/:conversationId/secret-rooms/:roomId/messages",
	validateBody(sendSecretRoomMessageSchema),
	async (c) => {
		const auth = getAuth(c);
		const conversationId = c.req.param("conversationId");
		const roomId = c.req.param("roomId");
		const body = c.req.valid("json");
		const db = c.get("db");
		await assertMember(db, conversationId, auth.userId);

		const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
		const res = await stub
			.sendSecretRoomMessage({
				conversationId,
				roomId,
				clientMsgId: body.client_msg_id,
				senderId: auth.userId,
				content: body.content,
			})
			.catch((err: unknown) => {
				if (err instanceof Error && err.message === "secret_room_not_found") {
					throw new ApiError(404, "secret_room_not_found");
				}
				if (err instanceof Error && err.message === "forbidden") {
					throw new ApiError(403, "forbidden");
				}
				if (err instanceof Error && err.message === "secret_room_expired") {
					throw new ApiError(409, "secret_room_expired");
				}
				if (err instanceof Error && err.message === "invalid_request") {
					throw new ApiError(400, "invalid_request");
				}
				throw err;
			});

		return c.json(res, 201);
	},
);

conversationRoutes.post("/:conversationId/read", validateBody(readSchema), async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const { last_read_seq } = c.req.valid("json");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const res = await stub.markRead(conversationId, auth.userId, last_read_seq);
	return c.json({ conversation_id: conversationId, ...res });
});

conversationRoutes.get("/:conversationId/ws", async (c) => {
	const auth = getAuth(c);
	const conversationId = c.req.param("conversationId");
	const db = c.get("db");
	await assertMember(db, conversationId, auth.userId);

	if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
		throw new ApiError(426, "invalid_request");
	}

	const stub = c.env.CONVERSATIONS.get(c.env.CONVERSATIONS.idFromName(conversationId));
	const headers = new Headers(c.req.raw.headers);
	headers.set("x-stratchat-user-id", auth.userId);
	headers.set("x-stratchat-session-id", auth.sessionId);
	headers.set("x-stratchat-device-id", auth.deviceId);
	headers.set("x-stratchat-conversation-id", conversationId);
	headers.set("x-partykit-room", conversationId);
	headers.set("x-partykit-namespace", "conversations");

	const forwarded = new Request(c.req.url, {
		method: c.req.method,
		headers,
	});
	return stub.fetch(forwarded);
});
