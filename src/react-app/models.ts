import type { DrawCardView } from "../shared/protocol";
import { t } from "./i18n";

export type { DrawCardView };

export interface User {
	user_id: string;
	email?: string | null;
	display_name: string | null;
	avatar_url: string | null;
}

export interface Conversation {
	is_hidden?: boolean;
	hidden_through_seq?: number | null;
	updated_at: number;
	latest_seq: number;
	last_read_seq: number;
	last_sender_id?: string;
	last_preview: string | null;
	unread_count: number;
	conversation_id: string;
	type: string;
	title: string | null;
	members: Array<{
		principal_id: string;
		principal_type: string;
		role?: string;
		display_name: string | null;
		avatar_url: string | null;
	}>;
}

export interface Message {
	conversation_id: string;
	created_at: number;
	seq: number;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	sender_type: string;
	type: string;
	content: string;
	metadata_json?: string;
}

export interface FriendItem {
	friendship_id: string;
	status: string;
	note?: string | null;
	user: User;
}

export function metaOf(message: Message): Record<string, unknown> {
	try {
		return JSON.parse(message.metadata_json || "{}") ?? {};
	} catch {
		return {};
	}
}

export function drawOf(message: Message): DrawCardView | null {
	if (message.type !== "draw") return null;
	const raw = metaOf(message).draw;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const d = raw as Partial<DrawCardView>;
	if (typeof d.draw_id !== "string" || typeof d.title !== "string") return null;
	return {
		draw_id: d.draw_id,
		creator_id: typeof d.creator_id === "string" ? d.creator_id : message.sender_id,
		title: d.title,
		is_public: Boolean(d.is_public),
		total_slots: Number(d.total_slots ?? 0),
		drawn_count: Number(d.drawn_count ?? 0),
		status: d.status === "closed" ? "closed" : "open",
		my_result:
			d.my_result && typeof d.my_result.label === "string"
				? { label: d.my_result.label, drawn_at: Number(d.my_result.drawn_at ?? 0) }
				: null,
		results: Array.isArray(d.results) ? d.results : null,
	};
}
export const chatTitle = (c: Conversation, id: string) => {
	const peer = c.members.find((m) => m.principal_id !== id);
	return c.title || peer?.display_name || t("chat.defaultTitle");
};
