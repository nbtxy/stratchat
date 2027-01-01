import { useEffect, useRef, useState } from "react";
import { t } from "./i18n";
import {
	secretRoomOf,
	type Conversation,
	type Message,
	type SecretRoomCardView,
	type SecretRoomMessage,
	type User,
} from "./models";
import { Avatar, chatTime, Icon, Sheet } from "./WorkspaceUI";

function formatRemaining(expiresAt: number, now: number): string {
	const diff = Math.max(0, Math.ceil((expiresAt - now) / 1000));
	if (diff <= 0) return t("secretRoom.expired");
	const hours = Math.floor(diff / 3600);
	const mins = Math.floor((diff % 3600) / 60);
	const secs = diff % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	const clock = hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
	return t("secretRoom.remaining", clock);
}

function useCountdown(expiresAt: number) {
	const [now, setNow] = useState(() => Date.now());
	const expired = now >= expiresAt;
	useEffect(() => {
		if (Date.now() >= expiresAt) {
			setNow(Date.now());
			return;
		}
		const id = window.setInterval(() => {
			const current = Date.now();
			setNow(current);
			if (current >= expiresAt) window.clearInterval(id);
		}, 1000);
		return () => window.clearInterval(id);
	}, [expiresAt]);
	return { now, expired };
}

export function SecretRoomCard({
	message,
	onOpen,
}: {
	message: Message;
	onOpen: (room: SecretRoomCardView) => void;
}) {
	const room = secretRoomOf(message);
	const { now, expired } = useCountdown(room?.expires_at ?? 0);

	if (!room) {
		return <div className="bubble">{message.content}</div>;
	}

	return (
		<div className="drawCard secretRoomCard">
			<div className="drawHeader">
				<span className="drawIcon secretRoomIcon" aria-hidden="true">
					<Icon name="secret" size={18} />
				</span>
				<div className="drawTitleWrap">
					<strong className="drawTitle">{room.title}</strong>
					<div className="drawMeta">
						<span className={"drawBadge" + (expired ? " private" : " public")}>
							{formatRemaining(room.expires_at, now)}
						</span>
						{room.can_enter && room.message_count !== null && (
							<span>{t("secretRoom.messageCount", String(room.message_count))}</span>
						)}
					</div>
				</div>
			</div>

			{room.can_enter ? (
				<div className="drawAction">
					<button
						type="button"
						className={expired || room.read_only ? "drawAddBtn secretRoomViewBtn" : "primary drawPickBtn"}
						onClick={() => onOpen(room)}
					>
						{room.read_only
							? "👁️ 上帝视角围观"
							: expired
								? t("secretRoom.viewHistory")
								: t("secretRoom.enter")}
					</button>
				</div>
			) : (
				<div className="drawPrivateNote">{t("secretRoom.invitedOnly")}</div>
			)}
		</div>
	);
}

const DURATION_PRESETS = [5, 15, 30, 60];

export function SecretRoomComposerSheet({
	activeConv,
	user,
	close,
	onSubmit,
}: {
	activeConv: Conversation;
	user: User;
	close: () => void;
	onSubmit: (title: string, memberUserIds: string[], durationMinutes: number) => Promise<void>;
}) {
	const [title, setTitle] = useState("");
	const [selected, setSelected] = useState<Set<string>>(() => new Set());
	const [duration, setDuration] = useState(15);
	const [busy, setBusy] = useState(false);

	const canSubmit = !busy && title.trim().length > 0 && selected.size >= 1 && duration >= 1 && duration <= 1440;

	const toggleMember = (uid: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(uid)) next.delete(uid);
			else next.add(uid);
			return next;
		});
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!canSubmit) return;
		setBusy(true);
		try {
			await onSubmit(title.trim(), Array.from(selected), duration);
			close();
		} finally {
			setBusy(false);
		}
	};

	return (
		<Sheet
			title={t("secretRoom.createTitle")}
			close={close}
			busy={busy}
			footer={
				<>
					<button type="button" disabled={busy} onClick={close}>
						{t("common.cancel")}
					</button>
					<button
						type="submit"
						form="secret-room-composer-form"
						className="primary"
						disabled={!canSubmit}
					>
						{busy ? t("chat.sending") : t("secretRoom.send")}
					</button>
				</>
			}
		>
			<form id="secret-room-composer-form" className="drawForm" onSubmit={handleSubmit}>
				<label>
					<span>{t("secretRoom.titleLabel")}</span>
					<input
						type="text"
						maxLength={80}
						placeholder={t("secretRoom.titlePlaceholder")}
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						autoFocus
					/>
				</label>

				<div className="drawItemsSection">
					<div className="drawItemsHeader">
						<span>{t("secretRoom.durationLabel")}</span>
						<small>{t("secretRoom.durationHint")}</small>
					</div>
					<div className="secretDurationRow">
						{DURATION_PRESETS.map((mins) => (
							<button
								key={mins}
								type="button"
								className={"secretDurationPill" + (duration === mins ? " active" : "")}
								onClick={() => setDuration(mins)}
							>
								{t("secretRoom.minutes", String(mins))}
							</button>
						))}
						<input
							type="number"
							min={1}
							max={1440}
							className="secretDurationInput"
							value={duration}
							onChange={(e) => {
								const v = Number.parseInt(e.target.value, 10);
								if (Number.isFinite(v)) setDuration(Math.max(1, Math.min(1440, v)));
							}}
						/>
					</div>
				</div>

				<div className="drawItemsSection">
					<div className="drawItemsHeader">
						<span>{t("secretRoom.membersLabel", String(selected.size))}</span>
						<small>{t("secretRoom.membersHint")}</small>
					</div>
					<div className="secretMemberList">
						{activeConv.members.map((m) => {
							const isMe = m.principal_id === user.user_id;
							const name = m.display_name || (isMe ? t("chat.me") : t("chat.memberFallback"));
							return (
								<label key={m.principal_id} className="secretMemberOption">
									<input
										type="checkbox"
										checked={selected.has(m.principal_id)}
										onChange={() => toggleMember(m.principal_id)}
									/>
									<Avatar src={m.avatar_url} name={name} kind={m.principal_type} size={28} />
									<span>
										{name}
										{isMe ? ` (${t("chat.me")})` : ""}
									</span>
								</label>
							);
						})}
					</div>
				</div>
			</form>
		</Sheet>
	);
}

export function SecretRoomModal({
	room,
	activeConv,
	user,
	messages,
	run,
	loadMessages,
	sendMessage,
	close,
}: {
	room: SecretRoomCardView;
	activeConv: Conversation;
	user: User;
	messages: SecretRoomMessage[];
	run: (action: () => Promise<unknown>) => void;
	loadMessages: (roomId: string) => Promise<void>;
	sendMessage: (roomId: string, content: string) => Promise<void>;
	close: () => void;
}) {
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const { now, expired } = useCountdown(room.expires_at);
	const endRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		run(() => loadMessages(room.room_id));
	}, [room.room_id]);

	useEffect(() => {
		endRef.current?.scrollIntoView({ block: "end" });
	}, [messages.length]);

	const memberName = (uid: string) => {
		if (uid === user.user_id) return user.display_name || t("chat.me");
		return (
			activeConv.members.find((m) => m.principal_id === uid)?.display_name ||
			t("chat.memberFallback")
		);
	};

	const handleSend = () => {
		const text = draft.trim();
		if (!text || sending || expired) return;
		setDraft("");
		setSending(true);
		run(async () => {
			try {
				await sendMessage(room.room_id, text);
			} catch (err) {
				setDraft((prev) => prev || text);
				throw err;
			} finally {
				setSending(false);
			}
		});
	};

	return (
		<Sheet
			title={room.title}
			close={close}
			wide
			footer={
				room.read_only ? (
					<div className="secretRoomExpiredBar">👁️ 上帝视角观察者模式 · 仅可围观不可发言</div>
				) : expired ? (
					<div className="secretRoomExpiredBar">{t("secretRoom.expiredNotice")}</div>
				) : (
					<div className="secretRoomComposer">
						<input
							type="text"
							placeholder={t("secretRoom.inputPlaceholder")}
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
									e.preventDefault();
									handleSend();
								}
							}}
						/>
						<button type="button" className="primary" disabled={!draft.trim() || sending} onClick={handleSend}>
							{t("common.send")}
						</button>
					</div>
				)
			}
		>
			<div className="secretRoomHeaderBar">
				<span className={"drawBadge" + (expired ? " private" : " public")}>
					{formatRemaining(room.expires_at, now)}
				</span>
				{room.members && (
					<span className="secretRoomMemberNames">
						{t("secretRoom.participants", room.members.map(memberName).join("、"))}
					</span>
				)}
			</div>
			<div className="secretRoomMessages">
				{messages.length === 0 ? (
					<p className="drawEmpty secretRoomEmpty">{t("chat.noMessages")}</p>
				) : (
					messages.map((m) => {
						const mine = m.sender_id === user.user_id;
						const sender = mine ? user : activeConv.members.find((p) => p.principal_id === m.sender_id);
						const label = memberName(m.sender_id);
						return (
							<div key={m.client_msg_id} className={"message" + (mine ? " mine" : "")}>
								<Avatar src={sender?.avatar_url} name={label} kind="user" size={32} />
								<div className="messageBody">
									{!mine && (
										<div className="sender">
											<strong>{label}</strong>
											<time>{chatTime(m.created_at)}</time>
										</div>
									)}
									<div className="bubble">{m.content}</div>
									{mine && <time>{chatTime(m.created_at)}</time>}
								</div>
							</div>
						);
					})
				)}
				<div ref={endRef} />
			</div>
		</Sheet>
	);
}
