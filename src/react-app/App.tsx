import { useEffect, useRef, useState } from "react";
import { AvatarCrop } from "./AvatarCrop";
import { t } from "./i18n";
import { chatTitle } from "./models";
import { useAppViewModel } from "./useAppViewModel";
import { Avatar, Badge, Icon, Sheet } from "./WorkspaceUI";
import { ChatsView } from "./ChatsView";
import { FriendsView } from "./FriendsView";
import { SettingsView } from "./SettingsView";
import "./workspace.css";

export function App({ onBackHome }: { onBackHome?: () => void } = {}) {
	const model = useAppViewModel();
	const [groupStep, setGroupStep] = useState<"info" | "invite" | "rename" | "remove">("info");
	const [groupAvatarSource, setGroupAvatarSource] = useState<ImageBitmap>();
	const groupAvatarPicker = useRef<HTMLInputElement>(null);
	const groupOpen = model.page === "workspace" ? model.group : null;
	const groupConvId = model.page === "workspace" ? model.groupChat?.conversation_id : undefined;
	useEffect(() => setGroupStep("info"), [groupOpen, groupConvId]);
	if (model.page === "loading") {
		return <div style={{ padding: 40, fontFamily: "system-ui" }}>{t("app.loading")}</div>;
	}

	if (model.page === "login") {
		const { email, setEmail, code, setCode, otpSent, otpSending, remaining, devCode, error, handleSendOtp, handleVerifyOtp } = model;
		return (
			<main className="authWrap">
				<div className="authCard">
					<img src="/favicon-192.png" alt="" width="52" />
					<h1 style={{ margin: "0 0 6px" }}>StratChat</h1>
					<p style={{ margin: "0 0 20px", color: "#64748b", fontSize: 14 }}>{t("auth.subtitle")}</p>
					<input
						className="field"
						placeholder={t("auth.emailPlaceholder")}
						value={email}
						disabled={otpSending}
						onChange={(e) => setEmail(e.target.value)}
					/>
					{otpSent && (
						<>
							<input
								className="field"
								placeholder={t("auth.codePlaceholder")}
								value={code}
								onChange={(e) => setCode(e.target.value)}
							/>
							{devCode && (
								<div style={{ fontSize: 12, color: "#0f766e", marginBottom: 10 }}>
									{t("auth.devCodePrefix")}
									<strong>{devCode}</strong>
								</div>
							)}
							<button className="primary" disabled={otpSending} onClick={handleVerifyOtp}>
								{t("auth.signIn")}
							</button>
						</>
					)}
					<button
						className={otpSent ? "resend" : "primary"}
						disabled={otpSending || remaining > 0 || !email.trim()}
						onClick={handleSendOtp}
					>
						{otpSending ? t("chat.sending") : remaining > 0 ? t("auth.resendCooldown", remaining)
							: otpSent ? t("auth.resend") : t("auth.sendCode")}
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
					{onBackHome && (
						<a
							href="/"
							onClick={(e) => {
								if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
								e.preventDefault();
								onBackHome();
							}}
							style={{
								display: "inline-block",
								marginTop: 14,
								fontSize: 13,
								color: "#6b707f",
								textDecoration: "none",
							}}
						>
							← {t("landing.nav.backHome")}
						</a>
					)}
				</div>
			</main>
		);
	}

	if (model.page === "profile") {
		const { user, displayNameInput, setDisplayNameInput, handleSaveProfile, error } = model;
		return (
			<main className="authWrap">
				<div className="authCard">
					<h2>{t("auth.chooseNickname")}</h2>
					<p>{user.email}</p>
					<input
						className="field"
						placeholder={t("auth.nicknamePlaceholder")}
						maxLength={64}
						value={displayNameInput}
						onChange={(e) => setDisplayNameInput(e.target.value)}
					/>
					<button className="primary" disabled={!displayNameInput.trim()} onClick={handleSaveProfile}>
						{t("auth.continue")}
					</button>
					{error && <p style={{ color: "#dc2626", fontSize: 13 }}>{error}</p>}
				</div>
			</main>
		);
	}

	const {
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
	} = model;
	const notice = error && (
		<button role="alert" className="error" onClick={() => setError(null)}>
			{error}
			<Icon name="close" size={16} />
		</button>
	);

	return (
		<div className={"workspace" + (activeConv ? " selected" : "")}>
			{groupAvatarSource && (
				<AvatarCrop
					image={groupAvatarSource}
					finish={(jpeg) => {
						groupAvatarSource.close();
						setGroupAvatarSource(undefined);
						if (jpeg) void updateGroupAvatar(jpeg);
					}}
				/>
			)}
			{removal && (
				<Sheet
					title={t("chat.removeTitle")}
					busy={removing}
					close={() => setRemoval(null)}
					footer={
						<>
							<button disabled={removing} onClick={() => setRemoval(null)}>
								{t("common.cancel")}
							</button>
							<button className="danger" disabled={removing} onClick={() => removeChat(removal)}>
								{t("chat.remove")}
							</button>
						</>
					}
				>
					<p>
						{t(
							"chat.removeConfirm",
							chatTitle(removal, user.user_id),
						)}
					</p>
				</Sheet>
			)}
			{leavingCandidate && (
				<Sheet
					title={t("group.leave")}
					busy={leavingGroup}
					close={() => setLeavingCandidate(null)}
					footer={
						<>
							<button disabled={leavingGroup} onClick={() => setLeavingCandidate(null)}>
								{t("common.cancel")}
							</button>
							<button
								className="danger"
								disabled={leavingGroup}
								onClick={() => leaveGroup(leavingCandidate)}
							>
								{leavingGroup ? t("group.leaving") : t("group.leave")}
							</button>
						</>
					}
				>
					<p>
						{leavingCandidate.members.some(
							(m) => m.principal_id === user.user_id && m.role === "owner",
						) && leavingCandidate.members.length > 1
							? t("group.leaveOwnerConfirm")
							: t("group.leaveConfirm")}
					</p>
				</Sheet>
			)}
			{!group && notice}
			{group && (
				<Sheet
					title={
						!groupChat
							? t("group.new")
							: groupStep === "invite"
								? t("group.inviteFriends")
								: groupStep === "rename"
									? t("group.renameTitle")
									: groupStep === "remove"
										? t("group.removeMembers")
										: t("group.infoTitle", groupChat.members.length)
					}
					close={() => route({ type: "dismiss" })}
					footer={
						!groupChat ? (
							<>
								<button onClick={() => route({ type: "dismiss" })}>{t("common.cancel")}</button>
								<button form="group" className="primary">
									{t("common.create")}
								</button>
							</>
						) : groupStep === "invite" ? (
							<>
								<button onClick={() => setGroupStep("info")}>{t("common.back")}</button>
								{(availableFriends.length > 0 || availableAgents.length > 0) && (
									<button form="group" className="primary">
										{t("common.invite")}
									</button>
								)}
							</>
						) : groupStep === "remove" ? (
							<>
								<button disabled={removingMembers} onClick={() => setGroupStep("info")}>
									{t("common.back")}
								</button>
								{removableMembers.length > 0 && (
									<button form="groupRemove" className="danger" disabled={removingMembers}>
										{removingMembers ? t("common.saving") : t("group.remove")}
									</button>
								)}
							</>
						) : groupStep === "rename" ? (
							<>
								<button disabled={renamingGroup} onClick={() => setGroupStep("info")}>
									{t("common.cancel")}
								</button>
								<button form="groupRename" className="primary" disabled={renamingGroup}>
									{renamingGroup ? t("common.saving") : t("common.save")}
								</button>
							</>
						) : (
							<button onClick={() => route({ type: "dismiss" })}>{t("common.done")}</button>
						)
					}
				>
					{notice}
					{groupChat && groupStep === "info" && (
						<>
							<div className="memberGrid">
								{groupChat.members.map((m) => (
									<div className="memberTile" key={m.principal_id}>
										<Avatar
											src={m.avatar_url}
											name={m.display_name || t("chat.memberFallback")}
											kind={m.principal_type}
											size={44}
										/>
										<span>
											{m.display_name || t("chat.memberFallback")}
											{m.principal_type === "agent" && (
												<span className="agentBadge">
													{m.is_builtin ? t("agents.badgeOfficial") : t("agents.badgeAI")}
												</span>
											)}
										</span>
									</div>
								))}
								<button
									type="button"
									className="memberTile"
									aria-label={t("group.inviteFriends")}
									onClick={() => setGroupStep("invite")}
								>
									<span className="memberAdd">
										<Icon name="add" size={20} />
									</span>
									<span>{t("common.invite")}</span>
								</button>
								{isGroupOwner && removableMembers.length > 0 && (
									<button
										type="button"
										className="memberTile"
										aria-label={t("group.removeMembers")}
										onClick={() => setGroupStep("remove")}
									>
										<span className="memberAdd">−</span>
										<span>{t("group.remove")}</span>
									</button>
								)}
							</div>
							<div className="groupSettings">
								<div className="groupSettingRow">
									<span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
										<Avatar
											src={groupChat.avatar_url}
											name={groupChat.title || t("chat.defaultTitle")}
											kind="group"
											size={36}
										/>
										<span>{t("group.avatar")}</span>
									</span>
									{isGroupOwner && (
										<span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
											<input
												ref={groupAvatarPicker}
												type="file"
												hidden
												accept="image/*"
												onChange={(e) => {
													const file = e.target.files?.[0];
													e.target.value = "";
													if (!file) return;
													void createImageBitmap(file)
														.then((bmp) => setGroupAvatarSource(bmp))
														.catch(() => setError(t("profile.invalidImage")));
												}}
											/>
											<button
												type="button"
												disabled={renamingGroup}
												onClick={() => groupAvatarPicker.current?.click()}
											>
												{t("profile.changeAvatar")}
											</button>
											{groupChat.avatar_url && (
												<button
													type="button"
													disabled={renamingGroup}
													onClick={() => void updateGroupAvatar(null)}
												>
													{t("profile.removeAvatar")}
												</button>
											)}
										</span>
									)}
								</div>
								{isGroupOwner ? (
									<button
										type="button"
										className="groupSettingRow"
										onClick={() => setGroupStep("rename")}
									>
										<span>{t("group.namePlaceholder")}</span>
										<span className="groupSettingValue">
											{(groupChat.title || t("chat.defaultTitle")) + " ›"}
										</span>
									</button>
								) : (
									<div className="groupSettingRow">
										<span>{t("group.namePlaceholder")}</span>
										<span className="groupSettingValue">
											{groupChat.title || t("chat.defaultTitle")}
										</span>
									</div>
								)}
								<button type="button" className="groupSettingRow" onClick={copyGroupInviteLink}>
									<span>{t("group.copyInviteLink")}</span>
									<span className="groupSettingValue">
										{groupInviteCopied ? t("group.inviteLinkCopied") : "›"}
									</span>
								</button>
							</div>
							<button
								type="button"
								className="groupDangerBtn"
								onClick={() => {
									route({ type: "dismiss" });
									setRemoval(groupChat);
								}}
							>
								{t("chat.remove")}
							</button>
							<button
								type="button"
								className="groupDangerBtn"
								onClick={() => {
									route({ type: "dismiss" });
									setLeavingCandidate(groupChat);
								}}
							>
								{t("group.leave")}
							</button>
						</>
					)}
					{groupChat && groupStep === "remove" && isGroupOwner && (
						<form
							id="groupRemove"
							onSubmit={(event) => {
								event.preventDefault();
								const ids = new FormData(event.currentTarget)
									.getAll("members")
									.map((v) => String(v));
								if (!ids.length) return;
								void removeGroupMembers(ids).then((ok) => {
									if (ok) setGroupStep("info");
								});
							}}
						>
							{removableMembers.length > 0 ? (
								<div className="list">
									{removableMembers.map((m) => (
										<label className="row" key={m.principal_id}>
											<Avatar
												size={32}
												src={m.avatar_url}
												name={m.display_name || t("chat.memberFallback")}
												kind={m.principal_type}
											/>
											<strong>
												{m.display_name || t("chat.memberFallback")}
												{m.principal_type === "agent" && (
													<span className="agentBadge">
														{m.is_builtin ? t("agents.badgeOfficial") : t("agents.badgeAI")}
													</span>
												)}
											</strong>
											<input
												type="checkbox"
												name="members"
												value={m.principal_id}
												disabled={removingMembers}
											/>
										</label>
									))}
								</div>
							) : (
								<p className="empty">{t("group.noRemovableMembers")}</p>
							)}
						</form>
					)}
					{groupChat && groupStep === "rename" && isGroupOwner && (
						<form
							id="groupRename"
							onSubmit={(event) => {
								event.preventDefault();
								const value = String(new FormData(event.currentTarget).get("title") || "");
								void renameGroup(value).then((ok) => {
									if (ok) setGroupStep("info");
								});
							}}
						>
							<input
								className="field"
								required
								disabled={renamingGroup}
								maxLength={80}
								pattern=".*\S.*"
								name="title"
								defaultValue={groupChat.title ?? ""}
								key={groupChat.conversation_id + ":" + (groupChat.title ?? "")}
								placeholder={t("group.namePlaceholder")}
							/>
						</form>
					)}
					{(!groupChat || groupStep === "invite") && (
						<form
							id="group"
							onSubmit={(event) => {
								event.preventDefault();
								submitGroup(new FormData(event.currentTarget));
							}}
						>
							{!groupChat && (
								<input
									className="field"
									required
									maxLength={80}
									pattern=".*\S.*"
									name="name"
									placeholder={t("group.namePlaceholder")}
								/>
							)}
							{availableFriends.length > 0 || availableAgents.length > 0 ? (
								<>
									{availableFriends.length > 0 && (
										<>
											{!groupChat && <h3>{t("group.inviteFriends")}</h3>}
											<div className="list">
												{availableFriends.map((f) => (
													<label className="row" key={f.friendship_id}>
														<Avatar
															size={32}
															src={f.user.avatar_url}
															name={f.user.display_name || f.user.email || ""}
														/>
														<strong>{f.user.display_name || f.user.email}</strong>
														<input type="checkbox" name="members" value={f.user.user_id} />
													</label>
												))}
											</div>
										</>
									)}
									{availableAgents.length > 0 && (
										<>
											<h3>{t("agents.sectionTitle")}</h3>
											<div className="list">
												{availableAgents.map((a) => (
													<label className="row" key={a.agent_id}>
														<Avatar size={32} src={a.avatar_url} name={a.name} kind="agent" />
														<strong>
															{a.name}
															<span className="agentBadge">
																{a.is_builtin ? t("agents.badgeOfficial") : t("agents.badgeAI")}
															</span>
														</strong>
														<input type="checkbox" name="members" value={a.agent_id} />
													</label>
												))}
											</div>
										</>
									)}
								</>
							) : (
								groupChat && <p className="empty">{t("group.noAvailableFriends")}</p>
							)}
						</form>
					)}
				</Sheet>
			)}

			<nav aria-label={t("nav.main")}>
				<button
					className="profile"
					onClick={() => {
						route({ type: "tab", tab: "settings" });
					}}
				>
					<Avatar src={user.avatar_url} name={name} size={36} />
					<span className="identity">
						<strong>{name}</strong>
						<small>{user.email}</small>
					</span>
				</button>
				{tabs.map(([key, label, count]) => (
					<button
						key={key}
						className={"navItem " + key}
						title={label}
						aria-label={label}
						aria-current={tab === key ? "page" : undefined}
						onClick={() => {
							route({ type: "tab", tab: key });
						}}
					>
						<Icon name={key} size={20} />
						<span>{label}</span>
						<Badge count={count} />
					</button>
				))}
			</nav>
			{tab === "chats" ? (
				<ChatsView model={model.chats} />
			) : activeConv ? (
				<ChatsView model={model.chats} standalone />
			) : (
				<main className="page">
					<header>
						<h1>{tabs.find(([key]) => key === tab)?.[1]}</h1>
						{tab === "friends" && (
							<button onClick={() => route({ type: "group", mode: "create" })}>
								<Icon name="friends" size={16} />
								{t("group.new")}
							</button>
						)}
					</header>
					<div className="pageScroll">
						<div className="pageContent">
							{tab === "settings" ? (
								<SettingsView model={model.settings} />
							) : (
								<FriendsView model={model.contacts} />
							)}
						</div>
					</div>
				</main>
			)}
		</div>
	);
}
