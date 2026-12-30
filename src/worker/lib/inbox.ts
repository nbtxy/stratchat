import type { Env } from "../env";

// Presence is only a routing hint. Membership still controls access to every event.
export async function notifyOnlineMembers(
	env: Env,
	conversationId: string,
	event: string,
	payload: unknown,
	excludeUserId?: string,
	targetUserIds?: string[],
): Promise<void> {
	const { results } = targetUserIds?.length
		? await env.DB.prepare(
				`SELECT m.user_id FROM conversation_members m
				 JOIN inbox_presence p ON p.user_id = m.user_id
				 WHERE m.conversation_id = ?
				   AND m.user_id IN (SELECT value FROM json_each(?))`,
			)
				.bind(conversationId, JSON.stringify(targetUserIds))
				.all<{ user_id: string }>()
		: await env.DB.prepare(
				`SELECT m.user_id FROM conversation_members m
				 JOIN inbox_presence p ON p.user_id = m.user_id
				 WHERE m.conversation_id = ?`,
			)
				.bind(conversationId)
				.all<{ user_id: string }>();
	await Promise.allSettled(
		results.map(async ({ user_id }) => {
			if (user_id === excludeUserId) return;
			const inbox = env.USER_INBOX.get(env.USER_INBOX.idFromName(user_id));
			await inbox.pushEvent(event, payload);
		}),
	);
}

export async function notifyOnlineMembersPerUser(
	env: Env,
	conversationId: string,
	event: string,
	buildPayload: (userId: string) => unknown,
	excludeUserId?: string,
): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT m.user_id FROM conversation_members m
		 JOIN inbox_presence p ON p.user_id = m.user_id
		 WHERE m.conversation_id = ?`,
	)
		.bind(conversationId)
		.all<{ user_id: string }>();
	await Promise.allSettled(
		results.map(async ({ user_id }) => {
			if (user_id === excludeUserId) return;
			const inbox = env.USER_INBOX.get(env.USER_INBOX.idFromName(user_id));
			await inbox.pushEvent(event, buildPayload(user_id));
		}),
	);
}

export async function notifyProfileUpdated(env: Env, userId: string): Promise<void> {
	const [chatPeers, friendPeers] = await Promise.all([
		env.DB.prepare(
			`SELECT DISTINCT m2.user_id
			 FROM conversation_members m1
			 JOIN conversation_members m2 ON m2.conversation_id = m1.conversation_id
			 JOIN inbox_presence p ON p.user_id = m2.user_id
			 WHERE m1.user_id = ?`,
		)
			.bind(userId)
			.all<{ user_id: string }>(),
		env.DB.prepare(
			`SELECT DISTINCT
			   CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END AS user_id
			 FROM friendships f
			 JOIN inbox_presence p
			   ON p.user_id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END
			 WHERE f.status = 'accepted' AND (f.requester_id = ? OR f.addressee_id = ?)`,
		)
			.bind(userId, userId, userId, userId)
			.all<{ user_id: string }>(),
	]);

	await Promise.allSettled([
		...chatPeers.results.map(({ user_id }) =>
			env.USER_INBOX.get(env.USER_INBOX.idFromName(user_id)).pushEvent("conversation.members", {
				user_id: userId,
			}),
		),
		...friendPeers.results.map(({ user_id }) =>
			env.USER_INBOX.get(env.USER_INBOX.idFromName(user_id)).pushEvent("friend.updated", {
				user_id: userId,
			}),
		),
	]);
}
