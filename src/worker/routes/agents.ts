import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agents, conversationMembers, conversations, users } from "../db/schema";
import type { AppEnv } from "../env";
import { pickRandomPersona } from "../lib/agentPersonas";
import {
	OFFICIAL_DEALER_DESCRIPTION,
	OFFICIAL_DEALER_NAME,
	OFFICIAL_DEALER_PERSONA_KEY,
	OFFICIAL_DEALER_SYSTEM_PROMPT,
} from "../lib/dealerSkills";
import { getAuth, requireUser } from "../lib/auth";
import { avatarDataPrefix, deleteAvatar, storeAvatar } from "../lib/avatar";
import { prefixedId } from "../lib/crypto";
import { ApiError, validateBody } from "../lib/errors";
import { notifyOnlineMembers, notifyProfileUpdated } from "../lib/inbox";

export const agentRoutes = new Hono<AppEnv>();

agentRoutes.use("*", requireUser);

const MAX_AGENTS_PER_USER = 20;

const createAgentSchema = z.object({
	name: z.string().trim().min(1).max(32),
	description: z.string().trim().max(160).optional(),
});

const updateAgentSchema = z.object({
	name: z.string().trim().min(1).max(32).optional(),
	description: z.string().trim().max(160).nullable().optional(),
	avatar_url: z.string().max(180000).startsWith(avatarDataPrefix).nullable().optional(),
});

function toAgentSummary(row: typeof agents.$inferSelect) {
	const isBuiltin = row.personaKey === OFFICIAL_DEALER_PERSONA_KEY;
	return {
		agent_id: row.agentId,
		owner_user_id: row.ownerUserId,
		name: row.name,
		avatar_url: row.avatarUrl,
		description: row.description,
		role: isBuiltin ? ("game_dealer" as const) : ("chat" as const),
		is_builtin: isBuiltin,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
	};
}

async function ensureOfficialDealerForUser(
	db: AppEnv["Variables"]["db"],
	userId: string,
): Promise<void> {
	const existing = await db
		.select({ agentId: agents.agentId })
		.from(agents)
		.where(and(eq(agents.ownerUserId, userId), eq(agents.personaKey, OFFICIAL_DEALER_PERSONA_KEY)))
		.get();
	if (existing) return;

	const agentId = prefixedId("agt");
	const now = Date.now();
	try {
		await db.batch([
			db.insert(users).values({
				userId: agentId,
				email: `${agentId}@agent.stratchat.local`,
				displayName: OFFICIAL_DEALER_NAME,
				avatarUrl: null,
				principalType: "agent",
				createdAt: now,
				lastLoginAt: now,
			}),
			db.insert(agents).values({
				agentId,
				ownerUserId: userId,
				name: OFFICIAL_DEALER_NAME,
				avatarUrl: null,
				description: OFFICIAL_DEALER_DESCRIPTION,
				personaKey: OFFICIAL_DEALER_PERSONA_KEY,
				systemPrompt: OFFICIAL_DEALER_SYSTEM_PROMPT,
				createdAt: now,
				updatedAt: now,
			}),
		]);
	} catch {
		// Ignore benign concurrent creation race
	}
}

export async function listUserAgents(
	db: AppEnv["Variables"]["db"],
	userId: string,
) {
	let rows = await db
		.select()
		.from(agents)
		.where(eq(agents.ownerUserId, userId))
		.orderBy(desc(agents.createdAt))
		.all();
	if (!rows.some((r) => r.personaKey === OFFICIAL_DEALER_PERSONA_KEY)) {
		await ensureOfficialDealerForUser(db, userId);
		rows = await db
			.select()
			.from(agents)
			.where(eq(agents.ownerUserId, userId))
			.orderBy(desc(agents.createdAt))
			.all();
	}
	// Keep official Game Dealer pinned first
	rows.sort((a, b) => {
		const aDealer = a.personaKey === OFFICIAL_DEALER_PERSONA_KEY ? 0 : 1;
		const bDealer = b.personaKey === OFFICIAL_DEALER_PERSONA_KEY ? 0 : 1;
		if (aDealer !== bDealer) return aDealer - bDealer;
		return b.createdAt - a.createdAt;
	});
	return rows.map(toAgentSummary);
}

agentRoutes.get("/", async (c) => {
	const auth = getAuth(c);
	const db = c.get("db");
	return c.json({ agents: await listUserAgents(db, auth.userId) });
});

agentRoutes.post("/", validateBody(createAgentSchema), async (c) => {
	const auth = getAuth(c);
	const { name, description } = c.req.valid("json");
	const db = c.get("db");

	const countRow = await c.env.DB.prepare(
		`SELECT COUNT(*) AS n FROM agents WHERE owner_user_id = ? AND persona_key <> ?`,
	)
		.bind(auth.userId, OFFICIAL_DEALER_PERSONA_KEY)
		.first<{ n: number }>();
	if (Number(countRow?.n ?? 0) >= MAX_AGENTS_PER_USER) {
		throw new ApiError(409, "agent_limit_reached");
	}

	const agentId = prefixedId("agt");
	const now = Date.now();
	const persona = pickRandomPersona();
	const cleanDesc = description?.trim() || null;

	await db.batch([
		db.insert(users).values({
			userId: agentId,
			email: `${agentId}@agent.stratchat.local`,
			displayName: name,
			avatarUrl: null,
			principalType: "agent",
			createdAt: now,
			lastLoginAt: now,
		}),
		db.insert(agents).values({
			agentId,
			ownerUserId: auth.userId,
			name,
			avatarUrl: null,
			description: cleanDesc,
			personaKey: persona.key,
			systemPrompt: persona.prompt,
			createdAt: now,
			updatedAt: now,
		}),
	]);

	return c.json(
		{
			agent: {
				agent_id: agentId,
				owner_user_id: auth.userId,
				name,
				avatar_url: null,
				description: cleanDesc,
				created_at: now,
				updated_at: now,
			},
		},
		201,
	);
});

agentRoutes.patch("/:agentId", validateBody(updateAgentSchema), async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	const body = c.req.valid("json");
	const db = c.get("db");

	const existing = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!existing) {
		throw new ApiError(404, "agent_not_found");
	}

	const nextName = body.name ?? existing.name;
	const nextDesc =
		body.description === undefined ? existing.description : body.description?.trim() || null;
	const changingAvatar = body.avatar_url !== undefined;
	const storedAvatar = body.avatar_url ? await storeAvatar(c.env, body.avatar_url) : body.avatar_url;
	const nextAvatarUrl = changingAvatar ? (storedAvatar ?? null) : existing.avatarUrl;
	const now = Date.now();

	try {
		await db.batch([
			db
				.update(agents)
				.set({
					name: nextName,
					description: nextDesc,
					...(changingAvatar ? { avatarUrl: nextAvatarUrl } : {}),
					updatedAt: now,
				})
				.where(eq(agents.agentId, agentId)),
			db
				.update(users)
				.set({
					displayName: nextName,
					...(changingAvatar ? { avatarUrl: nextAvatarUrl } : {}),
				})
				.where(eq(users.userId, agentId)),
		]);
	} catch (error) {
		c.executionCtx.waitUntil(deleteAvatar(c.env, storedAvatar));
		throw error;
	}
	if (changingAvatar && existing.avatarUrl) {
		c.executionCtx.waitUntil(deleteAvatar(c.env, existing.avatarUrl));
	}

	c.executionCtx.waitUntil(notifyProfileUpdated(c.env, agentId).catch(() => {}));

	return c.json({
		agent: toAgentSummary({
			...existing,
			name: nextName,
			description: nextDesc,
			avatarUrl: nextAvatarUrl,
			updatedAt: now,
		}),
	});
});

agentRoutes.delete("/:agentId", async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	const db = c.get("db");

	const existing = await db
		.select({ agentId: agents.agentId, personaKey: agents.personaKey })
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!existing) {
		throw new ApiError(404, "agent_not_found");
	}
	if (existing.personaKey === OFFICIAL_DEALER_PERSONA_KEY) {
		throw new ApiError(403, "forbidden");
	}

	const joinedConvs = await db
		.select({ conversationId: conversationMembers.conversationId })
		.from(conversationMembers)
		.where(eq(conversationMembers.userId, agentId))
		.all();

	await db.delete(users).where(eq(users.userId, agentId));

	for (const row of joinedConvs) {
		c.executionCtx.waitUntil(
			notifyOnlineMembers(c.env, row.conversationId, "conversation.members", {
				conversation_id: row.conversationId,
			}).catch(() => {}),
		);
	}

	return c.json({ ok: true, agent_id: agentId });
});

agentRoutes.post("/:agentId/dm", async (c) => {
	const auth = getAuth(c);
	const agentId = c.req.param("agentId");
	const db = c.get("db");

	const agent = await db
		.select()
		.from(agents)
		.where(and(eq(agents.agentId, agentId), eq(agents.ownerUserId, auth.userId)))
		.get();
	if (!agent) {
		throw new ApiError(404, "agent_not_found");
	}

	const dmKey = `dm_agent:${auth.userId}:${agentId}`;
	const findDM = () => db.select().from(conversations).where(eq(conversations.dmKey, dmKey)).get();
	const current = await findDM();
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
				{ conversationId, userId: agentId, role: "member", joinedAt: now },
			]),
		]);
	} catch (error) {
		const existing = await findDM();
		if (!existing) throw error;
		return c.json({ conversation_id: existing.conversationId, type: "dm_agent", created: false });
	}

	return c.json({ conversation_id: conversationId, type: "dm_agent", created: true }, 201);
});
