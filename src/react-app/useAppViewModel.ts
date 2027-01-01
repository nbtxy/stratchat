import { makePreview, thumbnailFor } from "./mediaPreview";
import { isMedia, mediaCache } from "./mediaCache";
import { useInbox } from "./useInbox";
import { applyMessage, applyRead, mergeMessages, HistoryCache, historyQuery } from "./chatSync";
import { resolveMentionIds } from "./mentions";
import { useOtpCooldown } from "./useOtpCooldown";
import { useFriendsViewModel } from "./useFriendsViewModel";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { t, useLanguage, locale, failure } from "./i18n";
import { apiFetch, RateLimitError, loadSession, saveSession } from "./api";
import {
	chatTitle,
	type AgentSummary,
	type HostSessionView,
	type User,
	type Conversation,
	type FriendItem,
	type Message,
	type SecretRoomMessage,
} from "./models";
import { initialRoute, navigate } from "./router";

const friendInvite =
	location.pathname === "/web/u/invite" ? new URLSearchParams(location.hash.slice(1)).get("email") : null;
const groupInviteCode =
	location.pathname === "/web/u/group" ? new URLSearchParams(location.hash.slice(1)).get("code") : null;

export function useAppViewModel() {
	const language = useLanguage();
	const [user, setUser] = useState<User | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	// Login & onboarding state
	const [email, updateEmail] = useState("");
	const { remaining, cooling, startCooldown } = useOtpCooldown(email);
	const [otpSending, setOtpSending] = useState(false);
	const sending = useRef(false);
	const [otpSent, setOtpSent] = useState(false);
	function setEmail(value: string) {
		if (sending.current) return;
		updateEmail(value);
		if (value.trim().toLowerCase() !== email.trim().toLowerCase()) {
			setError(null);
			setCode("");
			setDevCode(null);
			setOtpSent(false);
		}
	}
	useEffect(() => {
		if (remaining > 0) setOtpSent(true);
	}, [email, remaining]);
	const [code, setCode] = useState("");
	const [devCode, setDevCode] = useState<string | null>(null);
	const [displayNameInput, setDisplayNameInput] = useState("");

	// Main workspace state
	const [{ tab, activeConvId, group }, route] = useReducer(navigate, friendInvite, initialRoute);
	const [conversations, setConversations] = useState<Conversation[]>([]);
	const [messages, setMessages] = useState<Message[]>([]);
	const [secretRoomMessages, setSecretRoomMessages] = useState<Record<string, SecretRoomMessage[]>>({});
	const [hostSessions, setHostSessions] = useState<Record<string, HostSessionView | null>>({});
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const draft = activeConvId ? drafts[activeConvId] || "" : "";
	const setDraft = (value: string) => {
		if (activeConvId) setDrafts((prev) => ({ ...prev, [activeConvId]: value }));
	};
	const [reply, setReply] = useState<Message | null>(null);

	const [removal, setRemoval] = useState<Conversation | null>(null);
	const [removing, setRemoving] = useState(false);
	const [leavingCandidate, setLeavingCandidate] = useState<Conversation | null>(null);
	const [leavingGroup, setLeavingGroup] = useState(false);
	const [feedbackGroupEnabled, setFeedbackGroupEnabled] = useState(false);
	const [joiningFeedbackGroup, setJoiningFeedbackGroup] = useState(false);
	const [renamingGroup, setRenamingGroup] = useState(false);
	const [removingMembers, setRemovingMembers] = useState(false);
	const [groupInviteCopied, setGroupInviteCopied] = useState(false);
	const groupInviteHandled = useRef(false);
	useEffect(() => setGroupInviteCopied(false), [group, activeConvId]);

	const [outgoing, setOutgoing] = useState<FriendItem[]>([]);
	const [uploading, setUploading] = useState(false);

	const [friends, setFriends] = useState<FriendItem[]>([]);
	const [incomingFriends, setIncomingFriends] = useState<FriendItem[]>([]);
	const [agents, setAgents] = useState<AgentSummary[]>([]);

	const [search, setSearch] = useState("");

	const active = useRef(activeConvId);
	const visibleId = activeConvId;
	active.current = visibleId;
	useEffect(() => {
		setError(null);
	}, [group, tab]);
	const report = (e: unknown) =>
		setError(
			e instanceof TypeError ? failure("network_error") : e instanceof Error ? e.message : failure(null),
		);
	const run = (action: () => Promise<unknown>) => {
		setError(null);
		void action().catch(report);
	};
	const cache = useMemo(() => user ? new HistoryCache(user.user_id, loadSession()?.sessionId ?? "") : null, [user]);
	const conversationsRef = useRef(conversations);
	conversationsRef.current = conversations;
	// Advance only through contiguous messages. A later live frame must not skip a failed gap fill.
	const cursor = useRef(0);
	const highestLive = useRef(0);
	const refreshChats = useCallback(async () => {
		const { conversations: rows } = await apiFetch<{ conversations: Conversation[] }>("/api/v1/conversations");
		// A live message can overtake the HTTP response.
		setConversations(current => {
			const local = new Map(current.map(chat => [chat.conversation_id, chat]));
			return rows.map(row => {
				const newer = local.get(row.conversation_id);
				if (!newer) return row;
				if (newer.latest_seq > row.latest_seq) return { ...newer, members: row.members };
				if (newer.last_read_seq > row.last_read_seq)
					return applyRead([row], row.conversation_id, newer.last_read_seq)[0];
				return row;
			}).sort((a, b) => b.updated_at - a.updated_at);
		});
		return rows;
	}, []);
	useEffect(() => {
		route({ type: "hidden", ids: conversations.filter(c => c.is_hidden).map(c => c.conversation_id) });
	}, [conversations]);
	const refreshFriends = useCallback(async () => {
		const data = await apiFetch<{
			friends: FriendItem[];
			incoming: FriendItem[];
			outgoing: FriendItem[];
			agents?: AgentSummary[];
		}>("/api/v1/friends");
		setFriends(data.friends);
		setOutgoing(data.outgoing);
		setIncomingFriends(data.incoming);
		if (Array.isArray(data.agents)) {
			setAgents(data.agents);
		}
	}, []);
	const refreshAgents = useCallback(async () => {
		const data = await apiFetch<{ agents: AgentSummary[] }>("/api/v1/agents");
		setAgents(data.agents);
	}, []);
	const refreshWorkspace = useCallback(async () => {
		await Promise.all([refreshChats(), refreshFriends()]);
	}, [refreshChats, refreshFriends]);

	useEffect(() => {
		if (!loadSession()) return setLoading(false);
		void apiFetch<{ user: User; feedback_group_enabled?: boolean }>("/api/v1/auth/me")
			.then((me) => {
				setUser(me.user);
				setFeedbackGroupEnabled(Boolean(me.feedback_group_enabled));
			})
			.catch(report)
			.finally(() => setLoading(false));
	}, []);
	useEffect(() => {
		if (!groupInviteCode || groupInviteHandled.current || !user?.display_name) return;
		groupInviteHandled.current = true;
		window.history.replaceState(null, "", "/web/");
		run(async () => {
			const res = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/groups/join", {
				body: { code: groupInviteCode },
			});
			await refreshChats();
			route({ type: "chat", id: res.conversation_id });
		});
	}, [user?.display_name, refreshChats]);

	const reading = useRef(new Map<string, { timer: number; seq: number }>());
	const markRead = useCallback((id: string, seq: number) => {
		if (!seq || active.current !== id || document.hidden) return;
		if ((conversationsRef.current.find(c => c.conversation_id === id)?.last_read_seq ?? 0) >= seq) return;
		const pending = reading.current.get(id);
		if (pending) {
			pending.seq = Math.max(pending.seq, seq);
			return;
		}
		const timer = window.setTimeout(() => {
			const seq = reading.current.get(id)?.seq;
			reading.current.delete(id);
			if (!seq) return;
			void apiFetch<{ last_read_seq: number }>(`/api/v1/conversations/${id}/read`, {
				body: { last_read_seq: seq },
			}).then(r => setConversations(prev => applyRead(prev, id, r.last_read_seq))).catch(report);
		}, 150);
		reading.current.set(id, { timer, seq });
	}, []);
	useEffect(() => () => {
		for (const entry of reading.current.values()) clearTimeout(entry.timer);
		reading.current.clear();
	}, []);
	const pageRequests = useRef(new Map<string, Promise<void>>());
	const history = useCallback(async (id: string, before?: number, latest?: number) => {
		const key = id + ":" + (before ?? "sync");
		const pending = pageRequests.current.get(key);
		if (pending) return pending;
		const request = (async () => {
			let since = before ? 0 : cursor.current;
			let query = historyQuery(since, latest, before);
			if (!query) return markRead(id, since);
			for (;;) {
				const page = await apiFetch<{
					messages: Message[];
					latest_seq: number;
					host?: HostSessionView | null;
				}>(
					`/api/v1/conversations/${id}/messages?${query}`,
				);
				if (active.current !== id) return;
				if (page.host !== undefined) {
					setHostSessions((prev) => ({ ...prev, [id]: page.host ?? null }));
				}
				const latestPage = query.startsWith("before_seq=latest");
				cache?.put(id, page.messages, latestPage);
				setMessages(prev => mergeMessages(prev.filter(m => m.conversation_id === id &&
					(!latestPage || !m.seq || m.seq > page.latest_seq)), page.messages));
				if (before) return;
				const next = page.messages.at(-1)?.seq ?? since;
				cursor.current = Math.max(cursor.current, next);
				if (next <= since || cursor.current >= Math.max(page.latest_seq, highestLive.current)) {
					markRead(id, cursor.current);
					return;
				}
				since = cursor.current;
				query = `since_seq=${since}&limit=200`;
			}
		})();
		pageRequests.current.set(key, request);
		try { await request; } finally { pageRequests.current.delete(key); }
	}, [markRead, cache]);
	useEffect(() => {
		const rows = visibleId ? cache?.read(visibleId) ?? [] : [];
		cursor.current = highestLive.current = rows.at(-1)?.seq ?? 0;
		setMessages(rows);
		if (!visibleId || !cache) return;
		const chat = conversationsRef.current.find(c => c.conversation_id === visibleId);
		void history(visibleId, undefined, chat?.latest_seq).catch(report);
	}, [visibleId, cache, history]);
	useEffect(() => setReply(null), [activeConvId]);

	// An inbox echo confirms a send even if the HTTP response is lost.
	const unconfirmed = useRef(new Set<string>());
	const receive = (msg: Message) => {
		if (!user) return;
		if (msg.sender_id === user.user_id) unconfirmed.current.delete(msg.client_msg_id);
		cache?.put(msg.conversation_id, [msg]);
		const chat = conversationsRef.current.find(c => c.conversation_id === msg.conversation_id);
		if (!chat) void refreshChats().catch(report);
		setConversations(prev => applyMessage(prev, msg, user.user_id));
		if (msg.conversation_id !== active.current) return;
		highestLive.current = Math.max(highestLive.current, msg.seq);
		if (msg.seq === cursor.current + 1) cursor.current = msg.seq;
		else if (msg.seq > cursor.current) void history(msg.conversation_id).catch(report);
		setMessages(prev => mergeMessages(prev, [msg]));
		if (msg.seq === cursor.current) markRead(msg.conversation_id, msg.seq);
	};
	const updateMessage = (msg: Message) => {
		cache?.update(msg);
		if (msg.conversation_id !== active.current) return;
		setMessages(prev =>
			prev.map(m =>
				m.message_id === msg.message_id || m.client_msg_id === msg.client_msg_id ? msg : m,
			),
		);
	};
	const sync = () => {
		void refreshFriends().catch(report);
		void refreshChats().then(rows => {
			const chat = rows.find(c => c.conversation_id === active.current);
			if (chat && !chat.is_hidden && chat.latest_seq > cursor.current)
				return history(chat.conversation_id);
			if (chat && !chat.is_hidden) markRead(chat.conversation_id, cursor.current);
		}).catch(report);
	};
	const appendSecretRoomMessage = (msg: SecretRoomMessage) => {
		setSecretRoomMessages((prev) => {
			const list = prev[msg.room_id] ?? [];
			if (list.some((m) => m.message_id === msg.message_id || m.client_msg_id === msg.client_msg_id)) {
				return prev;
			}
			const next = [...list, msg].sort((a, b) => a.seq - b.seq || a.created_at - b.created_at);
			return { ...prev, [msg.room_id]: next };
		});
	};
	useInbox(user?.display_name ? user.user_id : undefined, {
		sync,
		event(event, payload) {
			if (event === "message.created") return receive(payload as Message);
			if (event === "message.updated") return updateMessage(payload as Message);
			if (event === "secret_room.message") return appendSecretRoomMessage(payload as SecretRoomMessage);
			if (event === "host.updated") {
				const p = payload as { conversation_id: string; host: HostSessionView | null };
				setHostSessions((prev) => ({ ...prev, [p.conversation_id]: p.host ?? null }));
				return;
			}
			if (event === "conversation.read") {
				const { conversation_id, last_read_seq } = payload as { conversation_id: string; last_read_seq: number };
				setConversations(prev => applyRead(prev, conversation_id, last_read_seq));
			} else if (event.startsWith("friend.")) void refreshFriends().catch(report);
			else if (event.startsWith("conversation.")) void refreshChats().catch(report);
		},
	});
	async function handleSendOtp() {
		if (sending.current || cooling() || !email.trim()) return;
		sending.current = true;
		setOtpSending(true);
		setError(null);
		try {
			const res = await apiFetch<{ dev_code?: string; cooldown_seconds?: number }>("/api/v1/auth/email/send", {
				body: { email: email.trim(), language: locale() },
				auth: false,
			});
			startCooldown(res.cooldown_seconds ?? 60);
			setOtpSent(true);
			setDevCode(res.dev_code ?? null);
		} catch (err) {
			if (err instanceof RateLimitError) startCooldown(err.seconds);
			report(err);
		} finally {
			sending.current = false;
			setOtpSending(false);
		}
	}

	async function handleVerifyOtp() {
		setError(null);
		try {
			const res = await apiFetch<{
				user: User;
				session_id: string;
				access_token: string;
				refresh_token: string;
				feedback_group_enabled?: boolean;
			}>("/api/v1/auth/email/verify", {
				body: { email, code, platform: "web", device_name: "Web Browser" },
				auth: false,
			});
			saveSession({
				sessionId: res.session_id,
				accessToken: res.access_token,
				refreshToken: res.refresh_token,
				userId: res.user.user_id,
			});
			setUser(res.user);
			setFeedbackGroupEnabled(Boolean(res.feedback_group_enabled));
		} catch (err) {
			report(err);
		}
	}

	async function handleSaveProfile() {
		setError(null);
		try {
			const res = await apiFetch<{ user: User }>("/api/v1/auth/profile", {
				method: "PATCH",
				body: {
					display_name: displayNameInput.trim(),
				},
			});
			setUser(res.user);
		} catch (err) {
			report(err);
		}
	}

	const loadFile = useCallback(async (key: string, name: string, size: number) => {
		const session = loadSession();
		if (!session || session.userId !== user?.user_id) return;
		const fetchFile = async () => {
			const { url } = await apiFetch<{ url: string }>("/api/v1/media/download", { body: { key } });
			const response = await fetch(url, { credentials: "omit" });
			if (response.status !== 200) throw new Error(t("media.downloadFailed"));
			return response.blob();
		};
		const blob = isMedia(name, size) ? await mediaCache(session).get(key, size, fetchFile) : await fetchFile();
		const current = loadSession();
		if (current?.userId !== session.userId || current.sessionId !== session.sessionId) return;
		return blob;
	}, [user?.user_id]);

	async function upload(file: File) {
		if (!activeConvId || uploading) return;
		if (!file.size || file.size > 50 * 1024 * 1024) throw new Error(t("error.invalid_size"));
		const session = loadSession();
		if (!session || session.userId !== user?.user_id) return;
		setUploading(true);
		try {
			const { size, name } = file;
			const { jpeg, duration } = await makePreview(file);
			const activeSession = loadSession();
			if (activeSession?.userId !== session.userId || activeSession.sessionId !== session.sessionId) return;
			type Target = { url: string; key: string };
			const { url, key, thumbnail: target } = await apiFetch<Target & { thumbnail?: Target & { size: number } }>("/api/v1/media/upload", {
				body: { conversation_id: activeConvId, size, name, thumbnail_size: jpeg?.size },
			});
			const put = async (url: string, body: Blob) => {
				const response = await fetch(url, { method: "PUT", body, credentials: "omit" });
				if (!response.ok) throw new Error(t("media.uploadFailed"));
			};
			const thumbnail = jpeg && thumbnailFor(key, target);
			await Promise.all([put(url, file), jpeg && thumbnail && target && put(target.url, jpeg)]);
			const current = loadSession();
			if (current?.userId !== session.userId || current.sessionId !== session.sessionId) return;
			if (thumbnail && jpeg) void mediaCache(session).store(thumbnail.key, jpeg);
			if (isMedia(name, size)) void mediaCache(session).store(key, file);
			await sendMessage(name, {
				type: "media",
				metadata_json: JSON.stringify({ key, size, name, thumbnail, duration }),
			});
		} finally {
			setUploading(false);
		}
	}

	async function sendMessage(content: string, extra: Record<string, string> = {}) {
		if (!activeConvId || !user) return;
		const id = "web_" + crypto.randomUUID();
		unconfirmed.current.add(id);
		if (active.current === activeConvId) setMessages(prev => mergeMessages(prev, [{
			conversation_id: activeConvId, sender_id: user.user_id, sender_type: "user",
			message_id: id, client_msg_id: id, seq: 0, created_at: Date.now(), type: "text", content, ...extra,
		}]));
		try {
			const sent = await apiFetch<{ message: Message }>(`/api/v1/conversations/${activeConvId}/messages`, {
				body: { client_msg_id: id, content, ...extra },
			});
			receive(sent.message);
		} catch (error) {
			if (!unconfirmed.current.delete(id)) return;
			setMessages(prev => prev.filter(m => m.seq || m.client_msg_id !== id));
			throw error;
		}
	}
	async function handleSendMessage() {
		if (!activeConvId || !draft.trim()) return;
		const content = draft.trim();
		setDraft("");
		try {
			setReply(null);
			const meta: Record<string, unknown> = {};
			if (reply) {
				meta.reply_to = reply.message_id;
				meta.quote = Array.from(reply.content).slice(0, 100).join("");
			}
			const conv = conversationsRef.current.find((c) => c.conversation_id === activeConvId);
			if (conv?.type === "group" && user) {
				const mentions = resolveMentionIds(content, conv.members, user.user_id);
				if (mentions.length) meta.mentions = mentions;
			}
			await sendMessage(
				content,
				Object.keys(meta).length ? { metadata_json: JSON.stringify(meta) } : {},
			);
		} catch (err) {
			setDrafts((prev) => ({
				...prev,
				[activeConvId]: prev[activeConvId] || content,
			}));
			if (active.current === activeConvId) setReply((prev) => prev ?? reply);
			report(err);
		}
	}

	async function createDraw(title: string, items: string[], isPublic: boolean) {
		if (!activeConvId || !user) return;
		const id = "web_" + crypto.randomUUID();
		const trimmedTitle = title.trim();
		const conv = conversationsRef.current.find((c) => c.conversation_id === activeConvId);
		const mentions =
			conv?.type === "group" ? resolveMentionIds(trimmedTitle, conv.members, user.user_id) : [];
		const res = await apiFetch<{ message: Message }>(`/api/v1/conversations/${activeConvId}/draws`, {
			body: {
				client_msg_id: id,
				title: trimmedTitle,
				items: items.map((item) => item.trim()).filter(Boolean),
				is_public: isPublic,
				...(mentions.length ? { mentions } : {}),
			},
		});
		receive(res.message);
	}

	async function pickDraw(drawId: string) {
		if (!activeConvId || !user) return;
		const res = await apiFetch<{ message: Message }>(
			`/api/v1/conversations/${activeConvId}/draws/${encodeURIComponent(drawId)}/pick`,
			{ method: "POST" },
		);
		updateMessage(res.message);
	}

	async function createPoll(title: string, options: string[], isAnonymous: boolean) {
		if (!activeConvId || !user) return;
		const id = "web_" + crypto.randomUUID();
		const trimmedTitle = title.trim();
		const conv = conversationsRef.current.find((c) => c.conversation_id === activeConvId);
		const mentions =
			conv?.type === "group" ? resolveMentionIds(trimmedTitle, conv.members, user.user_id) : [];
		const res = await apiFetch<{ message: Message }>(`/api/v1/conversations/${activeConvId}/polls`, {
			body: {
				client_msg_id: id,
				title: trimmedTitle,
				options: options.map((opt) => opt.trim()).filter(Boolean),
				is_anonymous: isAnonymous,
				...(mentions.length ? { mentions } : {}),
			},
		});
		receive(res.message);
	}

	async function votePoll(pollId: string, optionIndex: number) {
		if (!activeConvId || !user) return;
		const res = await apiFetch<{ message: Message }>(
			`/api/v1/conversations/${activeConvId}/polls/${encodeURIComponent(pollId)}/vote`,
			{ method: "POST", body: { option_index: optionIndex } },
		);
		updateMessage(res.message);
	}

	async function createSecretRoom(title: string, memberUserIds: string[], durationMinutes: number) {
		if (!activeConvId || !user) return;
		const id = "web_" + crypto.randomUUID();
		const res = await apiFetch<{ message: Message }>(
			`/api/v1/conversations/${activeConvId}/secret-rooms`,
			{
				body: {
					client_msg_id: id,
					title: title.trim(),
					member_user_ids: memberUserIds,
					duration_minutes: durationMinutes,
				},
			},
		);
		receive(res.message);
	}

	async function loadSecretRoomMessages(roomId: string) {
		if (!activeConvId || !user) return;
		const res = await apiFetch<{ messages: SecretRoomMessage[] }>(
			`/api/v1/conversations/${activeConvId}/secret-rooms/${encodeURIComponent(roomId)}/messages?limit=200`,
		);
		setSecretRoomMessages((prev) => ({
			...prev,
			[roomId]: res.messages,
		}));
	}

	async function sendSecretRoomMessage(roomId: string, content: string) {
		if (!activeConvId || !user) return;
		const id = "srm_" + crypto.randomUUID();
		const res = await apiFetch<{ message: SecretRoomMessage; card_message: Message }>(
			`/api/v1/conversations/${activeConvId}/secret-rooms/${encodeURIComponent(roomId)}/messages`,
			{
				body: { client_msg_id: id, content: content.trim() },
			},
		);
		appendSecretRoomMessage(res.message);
		if (res.card_message) updateMessage(res.card_message);
	}

	async function endHostSession() {
		if (!activeConvId || !user) return;
		await apiFetch(`/api/v1/conversations/${activeConvId}/host/end`, { method: "POST" });
		setHostSessions((prev) => ({ ...prev, [activeConvId]: null }));
	}

	async function setHostObserver(enabled: boolean) {
		if (!activeConvId || !user) return;
		const res = await apiFetch<{ host: HostSessionView | null; updated_messages?: Message[] }>(
			`/api/v1/conversations/${activeConvId}/host/observer`,
			{ body: { enabled } },
		);
		setHostSessions((prev) => ({ ...prev, [activeConvId]: res.host ?? null }));
		if (Array.isArray(res.updated_messages)) {
			for (const msg of res.updated_messages) updateMessage(msg);
		}
	}

	const contacts = useFriendsViewModel(friendInvite, run, refreshWorkspace);
	if (loading) return { page: "loading" } as const;
	if (!user)
		return {
			page: "login",
			email,
			setEmail,
			code,
			setCode,
			otpSent,
			otpSending,
			remaining,
			devCode,
			error,
			handleSendOtp,
			handleVerifyOtp,
		} as const;
	if (!user.display_name)
		return {
			page: "profile",
			user,
			displayNameInput,
			setDisplayNameInput,
			handleSaveProfile,
			error,
		} as const;

	const activeConv = activeConvId
		? conversations.find((c) => c.conversation_id === activeConvId)
		: undefined;
	const name = user.display_name;
	const tabs = [
		["chats", t("nav.chats"), conversations.reduce((sum, c) => sum + c.unread_count, 0)],
		["friends", t("nav.contacts"), incomingFriends.length],
		["settings", t("nav.settings"), 0],
	] as const;
	const query = search.trim().toLowerCase();
	const friendEmails = new Map(friends.map(({ user }) => [user.user_id, user.email?.toLowerCase()]));
	const results = conversations.filter((c) =>
		!query
			? !c.is_hidden
			: chatTitle(c, user.user_id).toLowerCase().includes(query) ||
				c.members.some(
					(m) =>
						m.principal_id !== user.user_id &&
						(m.display_name?.toLowerCase().includes(query) ||
							friendEmails.get(m.principal_id)?.includes(query)),
				),
	);
	const directPeers = new Set(
		conversations.filter((c) => c.type !== "group").flatMap((c) => c.members.map((m) => m.principal_id)),
	);
	const matches = query
		? [
				...friends.map((f) => ({
					id: f.user.user_id,
					label: f.user.display_name || f.user.email || t("friends.title"),
					email: f.user.email,
					avatar: f.user.avatar_url,
				})),
			].filter(
				(p) =>
					!directPeers.has(p.id) &&
					(p.label.toLowerCase().includes(query) || p.email?.toLowerCase().includes(query)),
			)
		: [];
	const title = activeConv ? chatTitle(activeConv, user.user_id) : "";
	const selectChat = (id: string) => {
		const show = () => route({ type: "chat", id });
		if (conversations.some((c) => c.conversation_id === id && c.is_hidden)) {
			setConversations((prev) =>
				prev.map((c) => (c.conversation_id === id ? { ...c, is_hidden: false } : c)),
			);
			setSearch("");
			show();
			run(async () => {
				try {
					await apiFetch("/api/v1/conversations/" + id + "/visibility", {
						body: { hidden: false },
					});
				} finally {
					await refreshChats().catch(() => {});
				}
			});
		} else show();
	};
	const removeChat = (chat: Conversation) =>
		run(async () => {
			setRemoving(true);
			try {
				await apiFetch("/api/v1/conversations/" + chat.conversation_id + "/visibility", {
					body: { hidden: true, through_seq: chat.latest_seq },
				});
				setSearch("");
			} finally {
				setRemoving(false);
				setRemoval(null);
				await refreshWorkspace();
			}
		});
	const leaveGroup = (chat: Conversation) =>
		run(async () => {
			setLeavingGroup(true);
			try {
				await apiFetch("/api/v1/conversations/" + chat.conversation_id + "/leave", {
					method: "POST",
				});
				setSearch("");
				if (activeConvId === chat.conversation_id) route({ type: "tab", tab: "chats" });
			} finally {
				setLeavingGroup(false);
				setLeavingCandidate(null);
				await refreshWorkspace();
			}
		});
	const startChat = (id: string) => {
		const existing = conversations.find(
			(c) => c.type === "dm_human" && c.members.some((m) => m.principal_id === id),
		);
		if (existing) {
			setSearch("");
			selectChat(existing.conversation_id);
			return;
		}
		run(async () => {
			const dm = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/dm", {
				body: { peer_user_id: id },
			});
			await refreshChats();
			setSearch("");
			selectChat(dm.conversation_id);
		});
	};
	const joinFeedbackGroup = () => {
		if (joiningFeedbackGroup) return;
		run(async () => {
			setJoiningFeedbackGroup(true);
			try {
				const res = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/feedback/join", {
					method: "POST",
				});
				await refreshChats();
				selectChat(res.conversation_id);
			} finally {
				setJoiningFeedbackGroup(false);
			}
		});
	};
	const loggedOut = () =>
		run(async () => {
			await apiFetch("/api/v1/auth/logout", { method: "POST" }).catch(() => {});
			await saveSession(null);
			location.replace("/");
		});
	const groupChat = group === "invite" ? activeConv : undefined;
	const isGroupOwner = Boolean(
		groupChat?.members.some((m) => m.principal_id === user.user_id && m.role === "owner"),
	);
	const availableFriends = friends.filter(
		(f) => !groupChat?.members.some((m) => m.principal_id === f.user.user_id),
	);
	const availableAgents = agents.filter(
		(a) => !groupChat?.members.some((m) => m.principal_id === a.agent_id),
	);
	const createAgent = async (agentName: string, description?: string) => {
		await apiFetch("/api/v1/agents", {
			body: { name: agentName.trim(), ...(description?.trim() ? { description: description.trim() } : {}) },
		});
		await refreshAgents();
	};
	const updateAgent = async (
		agentId: string,
		payload: { name?: string; description?: string | null; avatar_url?: string | null },
	) => {
		await apiFetch(`/api/v1/agents/${encodeURIComponent(agentId)}`, {
			method: "PATCH",
			body: payload,
		});
		await Promise.all([refreshAgents(), refreshChats()]);
	};
	const deleteAgent = (agentId: string) =>
		run(async () => {
			await apiFetch(`/api/v1/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
			await Promise.all([refreshAgents(), refreshChats()]);
		});
	const startAgentChat = (agentId: string) => {
		const existing = conversations.find(
			(c) => c.type === "dm_agent" && c.members.some((m) => m.principal_id === agentId),
		);
		if (existing) {
			setSearch("");
			selectChat(existing.conversation_id);
			return;
		}
		run(async () => {
			const dm = await apiFetch<{ conversation_id: string }>(
				`/api/v1/agents/${encodeURIComponent(agentId)}/dm`,
				{ method: "POST" },
			);
			await refreshChats();
			setSearch("");
			selectChat(dm.conversation_id);
		});
	};
	const removableMembers = isGroupOwner
		? (groupChat?.members.filter((m) => m.principal_id !== user.user_id) ?? [])
		: [];
	const removeGroupMembers = async (memberIds: string[]): Promise<boolean> => {
		if (!groupChat || !isGroupOwner || removingMembers || !memberIds.length) return false;
		setError(null);
		setRemovingMembers(true);
		try {
			await apiFetch(`/api/v1/conversations/${groupChat.conversation_id}/members/remove`, {
				method: "POST",
				body: { member_user_ids: memberIds },
			});
			await refreshChats();
			return true;
		} catch (err) {
			report(err);
			return false;
		} finally {
			setRemovingMembers(false);
		}
	};
	const renameGroup = async (title: string): Promise<boolean> => {
		if (!groupChat || !isGroupOwner || renamingGroup) return false;
		const trimmed = title.trim();
		if (!trimmed || trimmed === groupChat.title) return true;
		setError(null);
		setRenamingGroup(true);
		try {
			await apiFetch(`/api/v1/conversations/${groupChat.conversation_id}`, {
				method: "PATCH",
				body: { title: trimmed },
			});
			await refreshChats();
			return true;
		} catch (err) {
			report(err);
			return false;
		} finally {
			setRenamingGroup(false);
		}
	};
	const updateGroupAvatar = async (avatarUrl: string | null): Promise<boolean> => {
		if (!groupChat || !isGroupOwner || renamingGroup) return false;
		setError(null);
		setRenamingGroup(true);
		try {
			await apiFetch(`/api/v1/conversations/${groupChat.conversation_id}`, {
				method: "PATCH",
				body: { avatar_url: avatarUrl },
			});
			await refreshChats();
			return true;
		} catch (err) {
			report(err);
			return false;
		} finally {
			setRenamingGroup(false);
		}
	};
	const copyGroupInviteLink = () => {
		if (!groupChat) return;
		run(async () => {
			const { code } = await apiFetch<{ code: string }>(
				`/api/v1/conversations/${groupChat.conversation_id}/invite`,
				{ method: "POST" },
			);
			const url = `${location.origin}/u/group#code=${encodeURIComponent(code)}`;
			await navigator.clipboard.writeText(url);
			setGroupInviteCopied(true);
		});
	};

	const submitGroup = (form: FormData) => {
		if (group === "invite" && !groupChat) return;
		const member_user_ids = form.getAll("members");
		if (groupChat && !member_user_ids.length) {
			setError(t("group.selectFriendsRequired"));
			return;
		}
		run(async () => {
			let id = groupChat?.conversation_id;
			if (id)
				await apiFetch("/api/v1/conversations/" + id + "/members", {
					body: { member_user_ids },
				});
			else {
				const c = await apiFetch<{ conversation_id: string }>("/api/v1/conversations/groups", {
					body: { title: form.get("name"), member_user_ids },
				});
				id = c.conversation_id;
			}
			await refreshWorkspace();
			selectChat(id);
			route({ type: "dismiss" });
		});
	};

	return {
		page: "workspace",

		tab,
		tabs,
		route,
		activeConv,
		name,
		user,
		error,
		setError,
		removal,
		removing,
		setRemoval,
		removeChat,
		leavingCandidate,
		leavingGroup,
		setLeavingCandidate,
		leaveGroup,
		group,
		groupChat,
		isGroupOwner,
		renamingGroup,
		renameGroup,
		updateGroupAvatar,
		removableMembers,
		removingMembers,
		removeGroupMembers,
		copyGroupInviteLink,
		groupInviteCopied,
		availableFriends,
		availableAgents,
		submitGroup,
		chats: {
			route,
			activeConv,
			activeConvId,
			title,
			user,
			run,
			refreshWorkspace,
			setRemoval,
			search,
			setSearch,
			query,
			results,
			matches,
			startChat,
			selectChat,
			history,
			messages,
			loadFile,
			reply,
			setReply,
			draft,
			setDraft,
			uploading,
			upload,
			handleSendMessage,
			createDraw,
			pickDraw,
			createPoll,
			votePoll,
			secretRoomMessages,
			createSecretRoom,
			loadSecretRoomMessages,
			sendSecretRoomMessage,
			activeHost: activeConvId ? (hostSessions[activeConvId] ?? null) : null,
			endHostSession,
			setHostObserver,
		},
		contacts: {
			...contacts,
			startChat,
			friends,
			incomingFriends,
			outgoing,
			agents,
			createAgent,
			updateAgent,
			deleteAgent,
			startAgentChat,
			run,
		},
		settings: {
			name,
			user,
			setUser: (next: User) => {
				setUser(next);
				setConversations((prev) =>
					prev.map((conv) => ({
						...conv,
						members: conv.members.map((m) =>
							m.principal_id === next.user_id
								? { ...m, display_name: next.display_name, avatar_url: next.avatar_url }
								: m,
						),
					})),
				);
			},
			language,
			setError,
			loggedOut,
			feedbackGroupEnabled,
			joiningFeedbackGroup,
			joinFeedbackGroup,
		},
	} as const;
}

export type WorkspaceModel = Extract<ReturnType<typeof useAppViewModel>, { page: "workspace" }>;
