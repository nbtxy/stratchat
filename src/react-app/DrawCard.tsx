import { useState } from "react";
import { t } from "./i18n";
import { drawOf, type Conversation, type Message, type User } from "./models";
import { Icon, Sheet } from "./WorkspaceUI";

export function DrawCard({
	message,
	activeConv,
	user,
	run,
	pickDraw,
}: {
	message: Message;
	activeConv: Conversation;
	user: User;
	run: (action: () => Promise<unknown>) => void;
	pickDraw: (drawId: string) => Promise<void>;
}) {
	const draw = drawOf(message);
	const [picking, setPicking] = useState(false);

	if (!draw) {
		return <div className="bubble">{message.content}</div>;
	}

	const isCreator = draw.creator_id === user.user_id;
	const memberName = (uid: string) => {
		if (uid === user.user_id) return user.display_name || t("chat.me");
		return (
			activeConv.members.find((m) => m.principal_id === uid)?.display_name ||
			t("chat.memberFallback")
		);
	};

	const onPick = () => {
		if (picking || draw.my_result || draw.status === "closed") return;
		setPicking(true);
		run(async () => {
			try {
				await pickDraw(draw.draw_id);
			} finally {
				setPicking(false);
			}
		});
	};

	return (
		<div className="drawCard">
			<div className="drawHeader">
				<span className="drawIcon" aria-hidden="true">
					<Icon name="draw" size={18} />
				</span>
				<div className="drawTitleWrap">
					<strong className="drawTitle">{draw.title}</strong>
					<div className="drawMeta">
						<span>{t("draw.progress", `${draw.drawn_count} / ${draw.total_slots}`)}</span>
						<span className={"drawBadge" + (draw.is_public ? " public" : " private")}>
							{draw.is_public ? t("draw.publicBadge") : t("draw.privateBadge")}
						</span>
					</div>
				</div>
			</div>

			<div className="drawAction">
				{draw.my_result ? (
					<div className="drawMyResult">
						<span className="drawMyResultLabel">{t("draw.yourResult")}</span>
						<strong>{draw.my_result.label}</strong>
					</div>
				) : draw.status === "open" ? (
					<button type="button" className="primary drawPickBtn" disabled={picking} onClick={onPick}>
						{picking ? t("draw.picking") : t("draw.pickNow")}
					</button>
				) : (
					<div className="drawClosed">{t("draw.closed")}</div>
				)}
			</div>

			{draw.results !== null ? (
				<div className="drawResults">
					<div className="drawResultsHeader">
						{draw.is_public ? t("draw.resultsTitle") : t("draw.resultsCreatorOnly")}
					</div>
					{draw.results.length === 0 ? (
						<p className="drawEmpty">{t("draw.noResultsYet")}</p>
					) : (
						<ul className="drawResultList">
							{draw.results.map((entry) => (
								<li key={entry.user_id} className="drawResultRow">
									<span className="drawResultUser">{memberName(entry.user_id)}</span>
									<strong className="drawResultValue">{entry.label}</strong>
								</li>
							))}
						</ul>
					)}
				</div>
			) : (
				<div className="drawPrivateNote">{t("draw.privateHint")}</div>
			)}
		</div>
	);
}

export function DrawComposerSheet({
	close,
	onSubmit,
}: {
	close: () => void;
	onSubmit: (title: string, items: string[], isPublic: boolean) => Promise<void>;
}) {
	const [title, setTitle] = useState("");
	const [items, setItems] = useState<string[]>(["", ""]);
	const [isPublic, setIsPublic] = useState(true);
	const [busy, setBusy] = useState(false);

	const validItems = items.map((s) => s.trim()).filter(Boolean);
	const canSubmit = !busy && title.trim().length > 0 && validItems.length >= 2;

	const updateItem = (idx: number, value: string) => {
		setItems((prev) => prev.map((item, i) => (i === idx ? value : item)));
	};

	const removeItem = (idx: number) => {
		if (items.length <= 2) return;
		setItems((prev) => prev.filter((_, i) => i !== idx));
	};

	const addItem = () => {
		if (items.length >= 100) return;
		setItems((prev) => [...prev, ""]);
	};

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!canSubmit) return;
		setBusy(true);
		try {
			await onSubmit(title.trim(), validItems, isPublic);
			close();
		} finally {
			setBusy(false);
		}
	};

	return (
		<Sheet
			title={t("draw.createTitle")}
			close={close}
			busy={busy}
			footer={
				<>
					<button type="button" disabled={busy} onClick={close}>
						{t("common.cancel")}
					</button>
					<button
						type="submit"
						form="draw-composer-form"
						className="primary"
						disabled={!canSubmit}
					>
						{busy ? t("chat.sending") : t("draw.send")}
					</button>
				</>
			}
		>
			<form id="draw-composer-form" className="drawForm" onSubmit={handleSubmit}>
				<label>
					<span>{t("draw.titleLabel")}</span>
					<input
						type="text"
						maxLength={80}
						placeholder={t("draw.titlePlaceholder")}
						value={title}
						onChange={(e) => setTitle(e.target.value)}
						autoFocus
					/>
				</label>

				<div className="drawItemsSection">
					<div className="drawItemsHeader">
						<span>{t("draw.itemsLabel")}</span>
						<small>{t("draw.itemsHint")}</small>
					</div>
					<div className="drawItemsList">
						{items.map((item, idx) => (
							<div key={idx} className="drawItemRow">
								<input
									type="text"
									maxLength={60}
									placeholder={t("draw.itemPlaceholder", idx + 1)}
									value={item}
									onChange={(e) => updateItem(idx, e.target.value)}
								/>
								{items.length > 2 && (
									<button
										type="button"
										className="icon"
										aria-label={t("draw.removeItem")}
										onClick={() => removeItem(idx)}
									>
										<Icon name="close" size={16} />
									</button>
								)}
							</div>
						))}
					</div>
					{items.length < 100 && (
						<button type="button" className="drawAddBtn" onClick={addItem}>
							<Icon name="add" size={15} />
							{t("draw.addItem")}
						</button>
					)}
				</div>

				<label className="drawCheckboxRow">
					<input
						type="checkbox"
						checked={isPublic}
						onChange={(e) => setIsPublic(e.target.checked)}
					/>
					<span className="drawCheckboxText">
						<strong>{t("draw.publicToggle")}</strong>
						<small>{t("draw.publicToggleHint")}</small>
					</span>
				</label>
			</form>
		</Sheet>
	);
}
