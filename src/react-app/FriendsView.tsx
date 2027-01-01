import { useRef, useState } from "react";
import { AvatarCrop } from "./AvatarCrop";
import { t } from "./i18n";
import type { AgentSummary } from "./models";
import type { WorkspaceModel } from "./useAppViewModel";
import { Avatar, Icon, Sheet } from "./WorkspaceUI";

export function FriendsView({ model }: { model: WorkspaceModel["contacts"] }) {
	const {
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
		friendEmail,
		changeEmail,
		found,
		searchFriends,
		inviteFriend,
		decide,
	} = model;
	const [creatingAgent, setCreatingAgent] = useState(false);
	const [agentName, setAgentName] = useState("");
	const [agentDesc, setAgentDesc] = useState("");
	const [savingAgent, setSavingAgent] = useState(false);

	const [editingAgent, setEditingAgent] = useState<AgentSummary | null>(null);
	const [editName, setEditName] = useState("");
	const [editDesc, setEditDesc] = useState("");
	const [editAvatar, setEditAvatar] = useState<string | null | undefined>(undefined);
	const [editAvatarSource, setEditAvatarSource] = useState<ImageBitmap>();
	const [editAvatarError, setEditAvatarError] = useState("");
	const [savingEdit, setSavingEdit] = useState(false);
	const editAvatarPicker = useRef<HTMLInputElement>(null);

	const openEditAgent = (a: AgentSummary) => {
		setEditingAgent(a);
		setEditName(a.name);
		setEditDesc(a.description || "");
		setEditAvatar(undefined);
		setEditAvatarError("");
	};

	const submitEditAgent = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!editingAgent || !editName.trim() || savingEdit) return;
		setSavingEdit(true);
		try {
			await updateAgent(editingAgent.agent_id, {
				name: editName.trim(),
				description: editDesc.trim() || null,
				...(editAvatar !== undefined ? { avatar_url: editAvatar } : {}),
			});
			setEditingAgent(null);
		} finally {
			setSavingEdit(false);
		}
	};

	const submitAgent = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!agentName.trim() || savingAgent) return;
		setSavingAgent(true);
		try {
			await createAgent(agentName.trim(), agentDesc.trim() || undefined);
			setAgentName("");
			setAgentDesc("");
			setCreatingAgent(false);
		} finally {
			setSavingAgent(false);
		}
	};
	return (
		<>
			<h3>{t("friends.add")}</h3>
			<form
				className="inline"
				onSubmit={(e) => {
					e.preventDefault();
					searchFriends();
				}}
			>
				<input
					type="email"
					placeholder={t("friends.emailPlaceholder")}
					value={friendEmail}
					onChange={(e) => {
						changeEmail(e.target.value);
					}}
				/>
				<button className="primary" disabled={!friendEmail.trim()}>
					{t("common.search")}
				</button>
			</form>
			{found && (
				<div className="list">
					{!found.length && <p className="empty">{t("error.user_missing")}</p>}
					{found.map((u) => (
						<div className="row" key={u.user_id}>
							<Avatar size={36} src={u.avatar_url} name={u.display_name || u.email || ""} />
							<div className="identity">
								<strong>{u.display_name || u.email}</strong>
								<small>{u.email}</small>
							</div>
							{friends.some((f) => f.user.user_id === u.user_id) ? (
								<button onClick={() => startChat(u.user_id)}>{t("chat.directMessage")}</button>
							) : (
								<button onClick={() => inviteFriend(u.user_id)}>{t("friends.sendRequest")}</button>
							)}
						</div>
					))}
				</div>
			)}
			{incomingFriends.length > 0 && (
				<>
					<h3>{t("friends.requests")}</h3>
					<div className="list">
						{incomingFriends.map((r) => (
							<div className="row" key={r.friendship_id}>
								<Avatar src={r.user.avatar_url} name={r.user.display_name || r.user.email || ""} />
								<div className="identity">
									<strong>{r.user.display_name || r.user.email}</strong>
									<small>{r.note || r.user.email}</small>
								</div>
								{(["reject", "accept"] as const).map((decision) => (
									<button
										key={decision}
										className={decision === "accept" ? "primary" : "danger"}
										onClick={() => decide(r.friendship_id, decision)}
									>
										{decision === "accept" ? t("common.accept") : t("common.decline")}
									</button>
								))}
							</div>
						))}
					</div>
				</>
			)}
			<div className="sectionHeaderRow">
				<h3>{t("agents.countHeader", agents.length)}</h3>
				<button type="button" className="drawAddBtn" onClick={() => setCreatingAgent(true)}>
					<Icon name="add" size={14} />
					{t("agents.create")}
				</button>
			</div>
			<div className="list">
				{!agents.length && <p className="empty">{t("agents.empty")}</p>}
				{agents.map((a) => (
					<div className="row" key={a.agent_id}>
						<button
							type="button"
							className="agentRowMain"
							onClick={() => startAgentChat(a.agent_id)}
						>
							<Avatar src={a.avatar_url} name={a.name} kind="agent" size={38} />
							<span className="identity">
								<strong>
									{a.name}
									<span className="agentBadge">
										{a.is_builtin ? t("agents.badgeOfficial") : t("agents.badgeAI")}
									</span>
								</strong>
								<small>{a.description || t("agents.defaultDesc")}</small>
							</span>
						</button>
						<button
							type="button"
							className="icon"
							aria-label={t("agents.editTitle")}
							title={t("agents.editTitle")}
							onClick={() => openEditAgent(a)}
						>
							<Icon name="compose" size={16} />
						</button>
						{!a.is_builtin && (
							<button
								type="button"
								className="icon"
								aria-label={t("agents.delete")}
								title={t("agents.delete")}
								onClick={() => deleteAgent(a.agent_id)}
							>
								<Icon name="trash" size={16} />
							</button>
						)}
					</div>
				))}
			</div>
			{editAvatarSource && (
				<AvatarCrop
					image={editAvatarSource}
					finish={(jpeg) => {
						if (jpeg) setEditAvatar(jpeg);
						editAvatarSource.close();
						setEditAvatarSource(undefined);
					}}
				/>
			)}
			{editingAgent && !editAvatarSource && (
				<Sheet
					title={t("agents.editTitle")}
					busy={savingEdit}
					close={() => setEditingAgent(null)}
					footer={
						<>
							<button type="button" disabled={savingEdit} onClick={() => setEditingAgent(null)}>
								{t("common.cancel")}
							</button>
							<button
								type="submit"
								form="edit-agent-form"
								className="primary"
								disabled={!editName.trim() || savingEdit}
							>
								{savingEdit ? t("common.saving") : t("common.save")}
							</button>
						</>
					}
				>
					<form
						id="edit-agent-form"
						className="drawForm"
						onSubmit={(e) => {
							e.preventDefault();
							run(() => submitEditAgent(e));
						}}
					>
						<div className="row">
							<Avatar
								name={editName || editingAgent.name}
								src={editAvatar === undefined ? editingAgent.avatar_url : editAvatar}
								kind="agent"
								size={64}
							/>
							<input
								ref={editAvatarPicker}
								type="file"
								hidden
								accept="image/*"
								onChange={(e) => {
									const file = e.target.files?.[0];
									e.target.value = "";
									if (!file) return;
									setEditAvatarError("");
									void createImageBitmap(file)
										.then((bmp) => setEditAvatarSource(bmp))
										.catch(() => setEditAvatarError(t("profile.invalidImage")));
								}}
							/>
							<button type="button" disabled={savingEdit} onClick={() => editAvatarPicker.current?.click()}>
								{t("profile.changeAvatar")}
							</button>
							{(editAvatar === undefined ? editingAgent.avatar_url : editAvatar) && (
								<button type="button" disabled={savingEdit} onClick={() => setEditAvatar(null)}>
									{t("profile.removeAvatar")}
								</button>
							)}
						</div>
						{editAvatarError && <p role="alert">{editAvatarError}</p>}
						<label>
							<span>{t("agents.nameLabel")}</span>
							<input
								type="text"
								maxLength={32}
								placeholder={t("agents.namePlaceholder")}
								value={editName}
								onChange={(e) => setEditName(e.target.value)}
								autoFocus
							/>
						</label>
						<label>
							<span>{t("agents.descLabel")}</span>
							<input
								type="text"
								maxLength={160}
								placeholder={t("agents.descPlaceholder")}
								value={editDesc}
								onChange={(e) => setEditDesc(e.target.value)}
							/>
						</label>
					</form>
				</Sheet>
			)}
			{creatingAgent && (
				<Sheet
					title={t("agents.createTitle")}
					busy={savingAgent}
					close={() => setCreatingAgent(false)}
					footer={
						<>
							<button type="button" disabled={savingAgent} onClick={() => setCreatingAgent(false)}>
								{t("common.cancel")}
							</button>
							<button
								type="submit"
								form="create-agent-form"
								className="primary"
								disabled={!agentName.trim() || savingAgent}
							>
								{savingAgent ? t("common.saving") : t("common.create")}
							</button>
						</>
					}
				>
					<form
						id="create-agent-form"
						className="drawForm"
						onSubmit={(e) => {
							e.preventDefault();
							run(() => submitAgent(e));
						}}
					>
						<label>
							<span>{t("agents.nameLabel")}</span>
							<input
								type="text"
								maxLength={32}
								placeholder={t("agents.namePlaceholder")}
								value={agentName}
								onChange={(e) => setAgentName(e.target.value)}
								autoFocus
							/>
						</label>
						<label>
							<span>{t("agents.descLabel")}</span>
							<input
								type="text"
								maxLength={160}
								placeholder={t("agents.descPlaceholder")}
								value={agentDesc}
								onChange={(e) => setAgentDesc(e.target.value)}
							/>
						</label>
						<p className="drawEmpty">{t("agents.personaHint")}</p>
					</form>
				</Sheet>
			)}
			<h3>{t("friends.countHeader", friends.length)}</h3>
			<div className="list">
				{!friends.length && <p className="empty">{t("friends.empty")}</p>}
				{friends.map((f) => (
					<button className="row" key={f.friendship_id} onClick={() => startChat(f.user.user_id)}>
						<Avatar src={f.user.avatar_url} name={f.user.display_name || f.user.email || ""} size={38} />
						<span className="identity">
							<strong>{f.user.display_name || f.user.email}</strong>
							<small>{f.user.email}</small>
						</span>
						<Icon name="chats" />
					</button>
				))}
			</div>
			{outgoing.length > 0 && (
				<>
					<h3>{t("friends.sentRequests")}</h3>
					<div className="list">
						{outgoing.map((f) => (
							<div className="row" key={f.friendship_id}>
								<Avatar src={f.user.avatar_url} name={f.user.display_name || f.user.email || ""} size={34} />
								<strong>{f.user.display_name || f.user.email}</strong>
								<small>{t("friends.pending")}</small>
							</div>
						))}
					</div>
				</>
			)}
		</>
	);
}
