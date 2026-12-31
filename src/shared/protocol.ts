export type ConversationType = "dm_human" | "group";
export type MessageType = "text" | "markdown" | "media" | "system" | "draw" | "poll" | "secret_room";

export interface SecretRoomCardView {
	room_id: string;
	creator_id: string;
	title: string;
	expires_at: number;
	created_at: number;
	can_enter: boolean;
	members: string[] | null;
	message_count: number | null;
}

export interface SecretRoomMessage {
	seq: number;
	room_id: string;
	conversation_id: string;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	content: string;
	created_at: number;
}

export interface PollOptionView {
	index: number;
	label: string;
	count: number;
	voters: string[] | null;
}

export interface PollCardView {
	poll_id: string;
	creator_id: string;
	title: string;
	is_anonymous: boolean;
	total_votes: number;
	my_option_index: number | null;
	options: PollOptionView[];
}

export interface DrawResultEntry {
	user_id: string;
	label: string;
	drawn_at: number;
}

export interface DrawCardView {
	draw_id: string;
	creator_id: string;
	title: string;
	is_public: boolean;
	total_slots: number;
	drawn_count: number;
	status: "open" | "closed";
	my_result: { label: string; drawn_at: number } | null;
	results: DrawResultEntry[] | null;
}

export interface UserSummary {
	user_id: string;
	email?: string;
	display_name: string | null;
	avatar_url: string | null;
}

export interface SessionSummary {
	session_id: string;
	device_id: string;
	platform: string;
	device_name: string | null;
	is_current: boolean;
	last_seen: number;
	created_at: number;
}

export interface ConversationMessage {
	seq: number;
	message_id: string;
	client_msg_id: string;
	conversation_id: string;
	sender_id: string;
	sender_type: "user";
	type: MessageType;
	content: string;
	metadata_json?: string;
	created_at: number;
}

export interface WsEnvelope<T = unknown> {
	v: 1;
	event: string;
	ts: number;
	trace_id?: string;
	payload: T;
}

export interface WsSendMessagePayload {
	client_msg_id: string;
	type?: MessageType;
	content: string;
	metadata_json?: string;
}

export interface WsSyncPullPayload {
	since_seq: number;
	limit?: number;
}

export interface WsReadCursorPayload {
	last_read_seq: number;
}
