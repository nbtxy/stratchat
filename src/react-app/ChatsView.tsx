import { AttachmentButton } from "./AttachmentButton";
import { DrawCard, DrawComposerSheet } from "./DrawCard";
import { t } from "./i18n";
import {
	activeMentionQuery,
	insertMention,
	mentionCandidates,
	splitMentionSegments,
	type ActiveMention,
	type MentionTarget,
} from "./mentions";
import type { WorkspaceModel } from "./useAppViewModel";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import { chatTitle, metaOf, type Conversation, type User, type Message } from "./models";
import { Avatar, Badge, Icon, Inbox, Menu, chatTime } from "./WorkspaceUI";

// Keep untrusted reports as text and links. Remote images can track readers.
function Report({ text }: { text?: string }) {
	if (!text) return null;
	return (
		<div className="report">
			<Markdown
				skipHtml
				components={{
					img: ({ alt }) => <span>{alt || t("media.image")}</span>,
					a: ({ href, children }) =>
						href && /^https?:\/\//i.test(href) ? (
							<a href={href} target="_blank" rel="noreferrer noopener">
								{children}
							</a>
						) : (
							<span>{children}</span>
						),
				}}
			>
				{text}
			</Markdown>
		</div>
	);
}

function ChatMessage({
	m,
	activeConv,
	user,
	run,
	loadFile,
	pickDraw,
	setReply,
}: {
	m: Message;
	activeConv: Conversation;
	user: User;
	run: (action: () => Promise<unknown>) => void;
	loadFile: WorkspaceModel["chats"]["loadFile"];
	pickDraw: WorkspaceModel["chats"]["pickDraw"];
	setReply: (m: Message) => void;
}) {
	const mine = m.sender_id === user.user_id;
	const sender = mine ? user : activeConv.members.find((p) => p.principal_id === m.sender_id);
	const label = sender?.display_name || t("chat.memberFallback");
	const meta = metaOf(m);
	const groupLabel = !mine && activeConv.type === "group";
	return (
		<div className={"message" + (mine ? " mine" : "")}>
			<Avatar src={sender?.avatar_url} name={label} kind={m.sender_type} size={40} />
			<div className="messageBody">
				{groupLabel && (
					<div className="sender">
						<strong>{label}</strong>
						<time>{m.seq ? chatTime(m.created_at) : t("chat.sending")}</time>
					</div>
				)}
				{typeof meta.quote === "string" && <div className="quote">{meta.quote}</div>}
				{m.type === "draw" ? (
					<DrawCard message={m} activeConv={activeConv} user={user} run={run} pickDraw={pickDraw} />
				) : m.type === "media" && typeof meta.key === "string" ? (
					<AttachmentButton key={meta.key} fileKey={meta.key} name={String(meta.name || m.content)}
						meta={meta} loadFile={loadFile} run={run} />
				) : (
					<div className="bubble">
						{m.type === "markdown" ? (
							<Report text={m.content} />
						) : activeConv.type === "group" ? (
							splitMentionSegments(m.content, activeConv.members, t("group.mentionAll")).map(
								(seg, idx) =>
									seg.mention ? (
										<span key={idx} className="mention">
											{seg.text}
										</span>
									) : (
										<span key={idx}>{seg.text}</span>
									),
							)
						) : (
							m.content
						)}
					</div>
				)}
				{!groupLabel && <time>{m.seq ? chatTime(m.created_at) : t("chat.sending")}</time>}
			</div>
			<button
				disabled={!m.seq}
				className="icon reply"
				title={t("chat.reply")}
				aria-label={t("chat.reply")}
				onClick={() => {
					setReply(m);
				}}
			>
				<Icon name="reply" size={16} />
			</button>
		</div>
	);
}
export function ChatsView({ model, standalone = false }: { model: WorkspaceModel["chats"]; standalone?: boolean }) {
	const {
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
	} = model;
	const picker = useRef<HTMLInputElement>(null);
	const composer = useRef<HTMLTextAreaElement>(null);
	const end = useRef<HTMLDivElement>(null);
	const [drawComposerOpen, setDrawComposerOpen] = useState(false);
	const [mentionState, setMentionState] = useState<ActiveMention | null>(null);
	const [mentionIndex, setMentionIndex] = useState(0);
	const mentionList: MentionTarget[] =
		activeConv?.type === "group" && mentionState
			? mentionCandidates(mentionState.query, activeConv.members, user.user_id, t("group.mentionAll"))
			: [];
	useEffect(() => {
		setMentionState(null);
		setMentionIndex(0);
		setDrawComposerOpen(false);
	}, [activeConvId]);
	const syncMention = (text: string, cursor: number | null) => {
		if (activeConv?.type !== "group" || cursor === null) {
			setMentionState(null);
			return;
		}
		const found = activeMentionQuery(text, cursor);
		setMentionState(found);
		setMentionIndex(0);
	};
	const pickMention = (target: MentionTarget) => {
		if (!mentionState) return;
		const { nextText, nextCursor } = insertMention(draft, mentionState, target);
		setDraft(nextText);
		setMentionState(null);
		setMentionIndex(0);
		requestAnimationFrame(() => {
			const el = composer.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(nextCursor, nextCursor);
		});
	};
	useLayoutEffect(() => {
		const field = composer.current;
		if (!field) return;
		field.style.height = "auto";
		field.style.height = field.scrollHeight + "px";
	}, [draft, activeConvId]);
	const log = useRef<HTMLDivElement>(null);
	const anchor = useRef<HTMLElement | null>(null);
	const position = useRef(0);
	const first = messages[0];
	const last = messages.at(-1);
	const older = () => {
		const row = log.current?.querySelector<HTMLElement>(".message");
		if (!row || !first || first.seq <= 1 || anchor.current || first.conversation_id !== activeConvId) return;
		anchor.current = row;
		position.current = row.getBoundingClientRect().top;
		run(async () => {
			try { await history(first.conversation_id, first.seq); }
			catch (error) {
				if (anchor.current === row) anchor.current = null;
				throw error;
			}
		});
	};
	useLayoutEffect(() => {
		const saved = anchor.current;
		if (saved && log.current && saved.isConnected) {
			log.current.scrollTop += saved.getBoundingClientRect().top - position.current;
		}
		anchor.current = null;
	}, [first?.seq, activeConvId]);
	const atBottom = useRef(true);
	useLayoutEffect(() => { atBottom.current = true; }, [activeConvId]);
	useLayoutEffect(() => {
		if (atBottom.current || last?.sender_id === user.user_id)
			end.current?.scrollIntoView({ block: "end" });
	}, [last?.client_msg_id, activeConvId]);

	return (
		<>
			{!standalone && <Inbox>
				<header>
					<h1>{t("nav.chats")}</h1>
					<Menu label={t("common.new")} icon="compose">
						<button onClick={() => route({ type: "group", mode: "create" })}>
							<Icon name="friends" />
							{t("group.new")}
						</button>
						<button
							onClick={() => {
								route({ type: "tab", tab: "friends" });
							}}
						>
							<Icon name="add" />
							{t("friends.add")}
						</button>
						<button onClick={() => run(refreshWorkspace)}>
							<Icon name="refresh" />
							{t("common.refresh")}
						</button>
					</Menu>
				</header>
				<label className="search">
					<Icon name="search" size={17} />
					<input
						type="search"
						aria-label={t("chat.searchAria")}
						placeholder={t("chat.searchPlaceholder")}
						value={search}
						onChange={(e) => setSearch(e.target.value)}
					/>
				</label>
				<div className="threads">
					{results.map((c) => {
						const label = chatTitle(c, user.user_id);
						const sender =
							c.type === "group" && c.members.find((m) => m.principal_id === c.last_sender_id)?.display_name;
						return (
							<button
								className="chatRow"
								key={c.conversation_id}
								aria-current={activeConvId === c.conversation_id ? "true" : undefined}
								onClick={() => selectChat(c.conversation_id)}
								onContextMenu={(e) => {
									if (!c.is_hidden) {
										e.preventDefault();
										setRemoval(c);
									}
								}}
							>
								<Avatar
									src={c.members.find((m) => m.principal_id !== user.user_id)?.avatar_url}
									name={label}
									kind={c.type}
								/>
								<span className="identity">
									<span className="line">
										<strong>{label}</strong>
										<time>{chatTime(c.updated_at)}</time>
									</span>
									<span className="line">
										<small>
											{c.is_hidden && t("chat.removedPrefix")}
											{sender ? sender + "：" : ""}
											{c.last_preview || t("chat.noMessages")}
										</small>
										<Badge count={c.unread_count} />
									</span>
								</span>
							</button>
						);
					})}
					{matches.map((p) => (
						<button key={p.id} className="chatRow" onClick={() => startChat(p.id)}>
							<Avatar src={p.avatar} name={p.label} kind="user" />
							<span className="identity">
								<strong>{p.label}</strong>
								<small>{p.email}</small>
							</span>
							<Icon name="chats" />
						</button>
					))}
					{!results.length && !matches.length && (
						<p className="empty">{query ? t("chat.noMatches") : t("chat.emptyInbox")}</p>
					)}
				</div>
			</Inbox>}
			<main className="chat">
				{activeConv ? (
					<div className="thread" key={activeConv.conversation_id}>
						<header>
							<button
								className="icon back"
								style={standalone ? { display: "inline-grid" } : undefined}
								aria-label={t("common.back")}
								onClick={() => route({ type: "back" })}
							>
								<Icon name="back" />
							</button>
							<div className="identity">
								<strong>{title}</strong>
								{activeConv.type === "group" && <small>{t("group.memberCount", activeConv.members.length)}</small>}
							</div>
							{activeConv.type === "group" && (
								<button
									className="icon"
									aria-label={t("group.membersAndInvites")}
									title={t("group.membersAndInvites")}
									onClick={() => route({ type: "group", mode: "invite" })}
								>
									<Icon name="friends" />
								</button>
							)}
							<Menu label={t("chat.options")} icon="more">
								<button onClick={() => run(() => history(activeConv.conversation_id))}>
									<Icon name="refresh" />
									{t("chat.resync")}
								</button>
								<button className="danger" onClick={() => setRemoval(activeConv)}>
									<Icon name="trash" />
									{t("chat.remove")}
								</button>
							</Menu>
						</header>
						<div className="messages" role="log" ref={log} aria-label={t("chat.messagesAria")}
							onScroll={({ currentTarget: el }) => {
								if (anchor.current) position.current = anchor.current.getBoundingClientRect().top;
								atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
								if (el.scrollTop < 32 && !atBottom.current) older();
							}}>
							{first && first.seq > 1 && (
								<button className="older" onClick={older}>{t("chat.loadEarlier")}</button>
							)}
							{messages
								.filter((m) => m.conversation_id === activeConvId)
								.map((m) => (
									<ChatMessage
										key={m.client_msg_id}
										m={m}
										activeConv={activeConv}
										user={user}
										run={run}
										loadFile={loadFile}
										pickDraw={pickDraw}
										setReply={(message) => {
											setReply(message);
											composer.current?.focus();
										}}
									/>
								))}
							<div ref={end} />
						</div>
						<div className="composer">
							{mentionState && mentionList.length > 0 && (
								<div className="mentionMenu" role="listbox" aria-label={t("group.mentionAria")}>
									{mentionList.map((target, idx) => (
										<button
											key={target.id}
											type="button"
											role="option"
											aria-selected={idx === mentionIndex}
											className={"mentionOption" + (idx === mentionIndex ? " active" : "")}
											onMouseDown={(e) => {
												e.preventDefault();
												pickMention(target);
											}}
										>
											{target.isAll ? (
												<span className="mentionAllBadge">@</span>
											) : (
												<Avatar
													src={target.avatarUrl}
													name={target.displayName}
													kind={target.principalType}
													size={26}
												/>
											)}
											<span>{target.displayName}</span>
										</button>
									))}
								</div>
							)}
							{reply && (
								<div className="replyPreview">
									<span>
										{t("chat.replyPrefix")}
										{reply.content}
									</span>
									<button className="icon" aria-label={t("chat.cancelReply")} onClick={() => setReply(null)}>
										<Icon name="close" size={15} />
									</button>
								</div>
							)}
							<input
								type="file"
								ref={picker}
								hidden
								onChange={(e) => {
									const f = e.target.files?.[0];
									e.target.value = "";
									if (f) run(() => upload(f));
								}}
							/>
							<Menu label={t("common.more")} icon="add" placement="above">
								<button disabled={uploading} onClick={() => picker.current?.click()}>
									<Icon name="file" />
									{uploading ? t("media.uploading") : t("media.sendFile")}
								</button>
								<button onClick={() => setDrawComposerOpen(true)}>
									<Icon name="draw" />
									{t("draw.menuItem")}
								</button>
								{activeConv.type === "group" && (
									<button onClick={() => route({ type: "group", mode: "invite" })}>
										<Icon name="friends" />
										{t("group.inviteMembers")}
									</button>
								)}
							</Menu>
							<textarea
								aria-label={t("chat.composerAria")}
								placeholder={activeConv.type === "group" ? t("chat.messageGroupPlaceholder") : t("chat.messagePeerPlaceholder", title)}
								rows={1}
								ref={composer}
								value={draft}
								onChange={(e) => {
									setDraft(e.target.value);
									syncMention(e.target.value, e.target.selectionStart);
								}}
								onClick={(e) => syncMention(e.currentTarget.value, e.currentTarget.selectionStart)}
								onKeyUp={(e) => {
									if (["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"].includes(e.key)) return;
									syncMention(e.currentTarget.value, e.currentTarget.selectionStart);
								}}
								onKeyDown={(e) => {
									if (mentionState && mentionList.length > 0) {
										if (e.key === "ArrowDown") {
											e.preventDefault();
											setMentionIndex((i) => (i + 1) % mentionList.length);
											return;
										}
										if (e.key === "ArrowUp") {
											e.preventDefault();
											setMentionIndex((i) => (i - 1 + mentionList.length) % mentionList.length);
											return;
										}
										if (
											(e.key === "Enter" || e.key === "Tab") &&
											!e.nativeEvent.isComposing &&
											e.keyCode !== 229
										) {
											e.preventDefault();
											pickMention(mentionList[Math.min(mentionIndex, mentionList.length - 1)]);
											return;
										}
										if (e.key === "Escape") {
											e.preventDefault();
											setMentionState(null);
											return;
										}
									}
									if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
										e.preventDefault();
										setMentionState(null);
										void handleSendMessage();
									}
								}}
							/>
							<button
								className="send"
								aria-label={t("common.send")}
								title={t("chat.sendHint")}
								disabled={!draft.trim()}
								onClick={handleSendMessage}
							>
								<Icon name="send" size={20} />
							</button>
						</div>
						{drawComposerOpen && (
							<DrawComposerSheet
								close={() => setDrawComposerOpen(false)}
								onSubmit={async (drawTitle, drawItems, isPublic) => {
									await createDraw(drawTitle, drawItems, isPublic);
								}}
							/>
						)}
					</div>
				) : (
					<div className="empty placeholder">
						<Icon name="chats" size={50} />
						<h2>{t("chat.selectPrompt")}</h2>
					</div>
				)}
			</main>
		</>
	);
}
