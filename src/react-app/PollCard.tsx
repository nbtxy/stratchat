import { useRef, useState } from "react";
import { t } from "./i18n";
import {
	activeMentionQuery,
	deleteMentionBeforeCursor,
	insertMention,
	mentionCandidates,
	splitMentionSegments,
	type ActiveMention,
	type MentionTarget,
} from "./mentions";
import { pollOf, type Conversation, type Message, type User } from "./models";
import { Avatar, Icon, Sheet } from "./WorkspaceUI";

export function PollCard({
	message,
	activeConv,
	user,
	run,
	votePoll,
	observerReadOnly,
}: {
	message: Message;
	activeConv: Conversation;
	user: User;
	run: (action: () => Promise<unknown>) => void;
	votePoll: (pollId: string, optionIndex: number) => Promise<void>;
	observerReadOnly?: boolean;
}) {
	const poll = pollOf(message);
	const [votingIndex, setVotingIndex] = useState<number | null>(null);

	if (!poll) {
		return <div className="bubble">{message.content}</div>;
	}

	const memberName = (uid: string) => {
		if (uid === user.user_id) return user.display_name || t("chat.me");
		return (
			activeConv.members.find((m) => m.principal_id === uid)?.display_name ||
			t("chat.memberFallback")
		);
	};

	const hasVoted = poll.my_option_index !== null;

	const onVote = (optionIndex: number) => {
		if (observerReadOnly || hasVoted || votingIndex !== null) return;
		setVotingIndex(optionIndex);
		run(async () => {
			try {
				await votePoll(poll.poll_id, optionIndex);
			} finally {
				setVotingIndex(null);
			}
		});
	};

	return (
		<div className="drawCard pollCard">
			<div className="drawHeader">
				<span className="drawIcon" aria-hidden="true">
					<Icon name="poll" size={18} />
				</span>
				<div className="drawTitleWrap">
					<strong className="drawTitle">
						{activeConv.type === "group"
							? splitMentionSegments(poll.title, activeConv.members, t("group.mentionAll")).map(
									(seg, idx) =>
										seg.mention ? (
											<span key={idx} className="mention">
												{seg.text}
											</span>
										) : (
											<span key={idx}>{seg.text}</span>
										),
								)
							: poll.title}
					</strong>
					<div className="drawMeta">
						<span>
							{poll.expected_voters
								? `已投 ${poll.total_votes} / ${poll.expected_voters} 票`
								: t("poll.totalVotes", String(poll.total_votes))}
						</span>
						<span className={"drawBadge" + (poll.is_anonymous ? " private" : " public")}>
							{poll.is_anonymous ? t("poll.anonymousBadge") : t("poll.realNameBadge")}
						</span>
					</div>
				</div>
			</div>

			<div className="pollOptions">
				{poll.options.map((opt) => {
					const hideResults = Boolean(poll.counts_hidden);
					const pct =
						!hideResults && poll.total_votes > 0
							? Math.round((opt.count / poll.total_votes) * 100)
							: 0;
					const selected = poll.my_option_index === opt.index;
					const busy = votingIndex === opt.index;
					return (
						<button
							key={opt.index}
							type="button"
							className={"pollOption" + (selected ? " selected" : "")}
							disabled={hasVoted || Boolean(observerReadOnly) || votingIndex !== null}
							onClick={() => onVote(opt.index)}
						>
							<span className="pollBar" style={{ width: `${pct}%` }} aria-hidden="true" />
							<span className="pollOptionRow">
								<span className="pollOptionLabel">
									{selected && <span className="pollCheck">✓</span>}
									{opt.label}
								</span>
								{(busy || !hideResults) && (
									<span className="pollOptionCount">
										{busy ? "…" : `${opt.count} (${pct}%)`}
									</span>
								)}
							</span>
							{!poll.is_anonymous && opt.voters && opt.voters.length > 0 && (
								<span className="pollVoters">
									{opt.voters.map(memberName).join("、")}
								</span>
							)}
						</button>
					);
				})}
			</div>

			<div className="drawPrivateNote">
				{poll.counts_hidden
					? hasVoted
						? "已投票 · 全员投完后统一开票"
						: "匿名投票 · 全员投完后统一开票"
					: hasVoted
						? t("poll.votedHint")
						: poll.is_anonymous
							? t("poll.anonymousHint")
							: t("poll.realNameHint")}
			</div>
		</div>
	);
}

export function PollComposerSheet({
	activeConv,
	user,
	close,
	onSubmit,
}: {
	activeConv: Conversation;
	user: User;
	close: () => void;
	onSubmit: (title: string, options: string[], isAnonymous: boolean) => Promise<void>;
}) {
	const [title, setTitle] = useState("");
	const [options, setOptions] = useState<string[]>(["", ""]);
	const [isAnonymous, setIsAnonymous] = useState(false);
	const [busy, setBusy] = useState(false);
	const titleInput = useRef<HTMLInputElement>(null);
	const [mentionState, setMentionState] = useState<ActiveMention | null>(null);
	const [mentionIndex, setMentionIndex] = useState(0);

	const mentionList: MentionTarget[] =
		activeConv.type === "group" && mentionState
			? mentionCandidates(mentionState.query, activeConv.members, user.user_id, t("group.mentionAll"))
			: [];

	const syncMention = (text: string, cursor: number | null) => {
		if (activeConv.type !== "group" || cursor === null) {
			setMentionState(null);
			return;
		}
		const found = activeMentionQuery(text, cursor);
		setMentionState(found);
		setMentionIndex(0);
	};

	const pickMention = (target: MentionTarget) => {
		if (!mentionState) return;
		const { nextText, nextCursor } = insertMention(title, mentionState, target);
		setTitle(nextText);
		setMentionState(null);
		setMentionIndex(0);
		requestAnimationFrame(() => {
			const el = titleInput.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(nextCursor, nextCursor);
		});
	};

	const validOptions = options.map((s) => s.trim()).filter(Boolean);
	const canSubmit = !busy && title.trim().length > 0 && validOptions.length >= 2;

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!canSubmit) return;
		setBusy(true);
		try {
			await onSubmit(title.trim(), validOptions, isAnonymous);
			close();
		} finally {
			setBusy(false);
		}
	};

	return (
		<Sheet
			title={t("poll.createTitle")}
			close={close}
			busy={busy}
			footer={
				<>
					<button type="button" disabled={busy} onClick={close}>
						{t("common.cancel")}
					</button>
					<button
						type="submit"
						form="poll-composer-form"
						className="primary"
						disabled={!canSubmit}
					>
						{busy ? t("chat.sending") : t("poll.send")}
					</button>
				</>
			}
		>
			<form id="poll-composer-form" className="drawForm" onSubmit={handleSubmit}>
				<div className="drawTitleField">
					<label>
						<span>{t("poll.titleLabel")}</span>
						<input
							ref={titleInput}
							type="text"
							maxLength={80}
							placeholder={t("poll.titlePlaceholder")}
							value={title}
							onChange={(e) => {
								setTitle(e.target.value);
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
								if (
									e.key === "Backspace" &&
									activeConv.type === "group" &&
									e.currentTarget.selectionStart === e.currentTarget.selectionEnd &&
									e.currentTarget.selectionStart !== null
								) {
									const del = deleteMentionBeforeCursor(
										title,
										e.currentTarget.selectionStart,
										activeConv.members,
										t("group.mentionAll"),
									);
									if (del) {
										e.preventDefault();
										setTitle(del.nextText);
										setMentionState(null);
										requestAnimationFrame(() => {
											titleInput.current?.setSelectionRange(del.nextCursor, del.nextCursor);
										});
									}
								}
							}}
							autoFocus
						/>
					</label>
					{mentionState && mentionList.length > 0 && (
						<div className="drawMentionMenu" role="listbox" aria-label={t("group.mentionAria")}>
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
											size={24}
										/>
									)}
									<span>{target.displayName}</span>
								</button>
							))}
						</div>
					)}
				</div>

				<div className="drawItemsSection">
					<div className="drawItemsHeader">
						<span>{t("poll.optionsLabel")}</span>
						<small>{t("poll.optionsHint")}</small>
					</div>
					<div className="drawItemsList">
						{options.map((opt, idx) => (
							<div key={idx} className="drawItemRow">
								<input
									type="text"
									maxLength={60}
									placeholder={t("poll.optionPlaceholder", idx + 1)}
									value={opt}
									onChange={(e) =>
										setOptions((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
									}
								/>
								{options.length > 2 && (
									<button
										type="button"
										className="icon"
										aria-label={t("poll.removeOption")}
										onClick={() => setOptions((prev) => prev.filter((_, i) => i !== idx))}
									>
										<Icon name="close" size={16} />
									</button>
								)}
							</div>
						))}
					</div>
					{options.length < 20 && (
						<button
							type="button"
							className="drawAddBtn"
							onClick={() => setOptions((prev) => [...prev, ""])}
						>
							<Icon name="add" size={15} />
							{t("poll.addOption")}
						</button>
					)}
				</div>

				<label className="drawCheckboxRow">
					<input
						type="checkbox"
						checked={isAnonymous}
						onChange={(e) => setIsAnonymous(e.target.checked)}
					/>
					<span className="drawCheckboxText">
						<strong>{t("poll.anonymousToggle")}</strong>
						<small>{t("poll.anonymousToggleHint")}</small>
					</span>
				</label>
			</form>
		</Sheet>
	);
}
