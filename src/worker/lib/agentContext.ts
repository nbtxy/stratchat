import MiniSearch from "minisearch";
import type {
	ConversationMessage,
	DrawCardView,
	PollCardView,
	SecretRoomCardView,
	SecretRoomMessage,
} from "../../shared/protocol";

export interface LlmToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
}

export interface LlmChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content: string | null;
	reasoning_content?: string | null;
	tool_calls?: LlmToolCall[];
	tool_call_id?: string;
	name?: string;
}

export interface ContextMember {
	user_id: string;
	display_name: string | null;
	principal_type: string;
}

export interface AgentSecretRoomContext {
	room: SecretRoomCardView;
	messages: SecretRoomMessage[];
}

export interface BuildAgentContextInput {
	agentId: string;
	agentName: string;
	personaPrompt: string;
	conversationType: "dm_agent" | "group";
	groupTitle: string | null;
	members: ContextMember[];
	candidates: ConversationMessage[];
	triggerMessage: ConversationMessage;
	hop: number;
	isDealer?: boolean;
	secretRooms?: AgentSecretRoomContext[];
	hostContext?: {
		isActiveHost: boolean;
		canStartHosting: boolean;
		goal?: string;
		skillId?: string | null;
		skillInstructions?: string | null;
		availableSkillsSummary?: string;
		stateJson?: string | null;
		pendingWaitsSummary?: string;
		observerNames?: string[];
		eventNotice?: string;
	};
	maxMessages?: number;
	maxChars?: number;
}

export function tokenizeBilingual(text: string): string[] {
	const tokens: string[] = [];
	const lower = text.toLowerCase();
	const latin = lower.match(/[a-z0-9_]{2,}/g);
	if (latin) tokens.push(...latin);

	const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
	if (cjkRuns) {
		for (const run of cjkRuns) {
			if (run.length === 1) {
				tokens.push(run);
			} else {
				for (let i = 0; i < run.length - 1; i++) {
					tokens.push(run.slice(i, i + 2));
				}
			}
		}
	}
	return tokens;
}

function parseMeta(raw?: string): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function formatClock(ts: number): string {
	const d = new Date(ts);
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

function memberLabel(uid: string, membersById: Map<string, ContextMember>): string {
	const m = membersById.get(uid);
	return m?.display_name?.trim() || uid;
}

function renderMessageTextForAgent(
	msg: ConversationMessage,
	membersById: Map<string, ContextMember>,
): { title: string; body: string } {
	const meta = parseMeta(msg.metadata_json);
	if (msg.type === "media") {
		const name = typeof meta.name === "string" ? meta.name : msg.content;
		return { title: name, body: `[发送了文件: ${name}]` };
	}
	if (msg.type === "draw" && meta.draw && typeof meta.draw === "object") {
		const d = meta.draw as DrawCardView;
		const statusText = `已抽 ${d.drawn_count}/${d.total_slots}`;
		const parts: string[] = [
			`[抽签卡片 draw_id=${d.draw_id}「${d.title}」(${statusText}${d.is_public ? "，公示" : "，不公示"})`,
		];
		if (d.my_result) {
			parts.push(
				d.is_public
					? `你已抽到:${d.my_result.label}`
					: `你的私密底牌(仅你可见，严禁直接说出原词):${d.my_result.label}`,
			);
		} else if (d.status === "open") {
			parts.push("你尚未抽签");
		}
		if (Array.isArray(d.results) && d.results.length > 0) {
			const list = d.results.map((r) => `${memberLabel(r.user_id, membersById)}=${r.label}`).join("、");
			parts.push(
				d.is_public
					? `结果:${list}`
					: `仅你(发起人)可见的全员私密底牌(游戏揭晓前严禁在公屏透露或暗示):${list}`,
			);
		}
		return { title: d.title, body: parts.join("；") + "]" };
	}
	if (msg.type === "poll" && meta.poll && typeof meta.poll === "object") {
		const p = meta.poll as PollCardView;
		const opts = p.options
			.map((o) => {
				if (p.counts_hidden) return `[index:${o.index}]${o.label}`;
				const voters =
					!p.is_anonymous && Array.isArray(o.voters) && o.voters.length > 0
						? `(${o.voters.map((v) => memberLabel(v, membersById)).join("、")})`
						: "";
				return `[index:${o.index}]${o.label}:${o.count}票${voters}`;
			})
			.join("；");
		const voteState =
			p.my_option_index !== null ? `你已投index:${p.my_option_index}` : "你尚未投票";
		const progressText = p.expected_voters
			? `共${p.total_votes}/${p.expected_voters}票`
			: `共${p.total_votes}票`;
		const hiddenNote = p.counts_hidden ? "，全员投完后统一开票" : "";
		return {
			title: p.title,
			body: `[投票卡片 poll_id=${p.poll_id}「${p.title}」(${p.is_anonymous ? "匿名" : "实名"}，${progressText}，${voteState}${hiddenNote})：${opts}]`,
		};
	}
	if (msg.type === "secret_room" && meta.secret_room && typeof meta.secret_room === "object") {
		const r = meta.secret_room as SecretRoomCardView;
		const ended = Date.now() >= r.expires_at ? "已结束" : "进行中";
		const access = r.can_enter ? "你已受邀可进入" : "仅受邀成员可进入";
		return {
			title: r.title,
			body: `[限时神秘小群 room_id=${r.room_id}「${r.title}」(${ended}，${access})]`,
		};
	}
	return { title: "", body: msg.content };
}

export function selectAttentionMessages(
	candidates: ConversationMessage[],
	triggerMessage: ConversationMessage,
	agentId: string,
	membersById: Map<string, ContextMember>,
	maxMessages = 22,
	maxChars = 4800,
): ConversationMessage[] {
	const byId = new Map<string, ConversationMessage>();
	const sorted = [...candidates].sort((a, b) => a.seq - b.seq);
	for (const m of sorted) byId.set(m.message_id, m);
	if (!byId.has(triggerMessage.message_id)) {
		sorted.push(triggerMessage);
		sorted.sort((a, b) => a.seq - b.seq);
		byId.set(triggerMessage.message_id, triggerMessage);
	}

	// 1. Reply ancestor chain (mandatory, up to 10 hops)
	const mandatoryIds = new Set<string>([triggerMessage.message_id]);
	const threadParents = new Set<string>();
	let cur: ConversationMessage | undefined = triggerMessage;
	for (let step = 0; step < 10 && cur; step++) {
		const meta = parseMeta(cur.metadata_json);
		const parentId = typeof meta.reply_to === "string" ? meta.reply_to : "";
		if (!parentId) break;
		threadParents.add(parentId);
		const parent = byId.get(parentId);
		if (!parent || mandatoryIds.has(parent.message_id)) break;
		mandatoryIds.add(parent.message_id);
		cur = parent;
	}

	// 2. Sender burst immediately preceding triggerMessage (within 2 minutes)
	const triggerIdx = sorted.findIndex((m) => m.message_id === triggerMessage.message_id);
	let lastBurstTime = triggerMessage.created_at;
	for (let i = triggerIdx - 1; i >= 0 && mandatoryIds.size < 8; i--) {
		const m = sorted[i];
		if (m.sender_id !== triggerMessage.sender_id) break;
		if (lastBurstTime - m.created_at > 2 * 60 * 1000) break;
		mandatoryIds.add(m.message_id);
		lastBurstTime = m.created_at;
	}

	// 3. Build MiniSearch BM25/TF-IDF index over candidate pool
	const miniSearch = new MiniSearch<{
		id: string;
		title: string;
		text: string;
		sender: string;
	}>({
		fields: ["title", "text", "sender"],
		storeFields: [],
		tokenize: tokenizeBilingual,
		processTerm: (term) => term,
		searchOptions: {
			boost: { title: 2.4, text: 1.5, sender: 1.1 },
			combineWith: "OR",
		},
	});

	const renderedMap = new Map<string, { title: string; body: string }>();
	const docs = sorted.map((m) => {
		const rendered = renderMessageTextForAgent(m, membersById);
		renderedMap.set(m.message_id, rendered);
		return {
			id: m.message_id,
			title: rendered.title,
			text: rendered.body,
			sender: memberLabel(m.sender_id, membersById),
		};
	});
	miniSearch.addAll(docs);

	// Query MiniSearch using trigger message + reply ancestor text
	const queryParts: string[] = [];
	for (const id of mandatoryIds) {
		const r = renderedMap.get(id);
		if (r) queryParts.push(r.title, r.body);
	}
	const queryText = queryParts.join(" ").trim();
	const lexicalScores = new Map<string, number>();
	if (queryText) {
		const hits = miniSearch.search(queryText);
		const maxScore = hits[0]?.score || 1;
		for (const hit of hits) {
			lexicalScores.set(String(hit.id), (hit.score / maxScore) * 5.0);
		}
	}

	// 4. Combine structured graph signals + lexical score + temporal decay
	const triggerMeta = parseMeta(triggerMessage.metadata_json);
	const triggerMentions = new Set<string>(
		Array.isArray(triggerMeta.mentions)
			? triggerMeta.mentions.filter((v): v is string => typeof v === "string")
			: [],
	);
	const scores = new Map<string, number>();

	for (let i = 0; i < sorted.length; i++) {
		const m = sorted[i];
		if (m.seq > triggerMessage.seq) continue;
		if (mandatoryIds.has(m.message_id)) {
			scores.set(m.message_id, 1000);
			continue;
		}
		const meta = parseMeta(m.metadata_json);
		const seqDelta = Math.max(0, triggerMessage.seq - m.seq);
		const decay = Math.exp(-seqDelta / 45);
		let score = (lexicalScores.get(m.message_id) ?? 0) * decay;

		// Sibling reply in same reply thread
		if (typeof meta.reply_to === "string" && threadParents.has(meta.reply_to)) {
			score += 7.5;
		}

		// Local temporal neighborhood (up to 4 immediate messages within 3 minutes)
		if (triggerIdx - i > 0 && triggerIdx - i <= 4 && triggerMessage.created_at - m.created_at <= 3 * 60 * 1000) {
			score += 3.5;
		}

		// Participant affinity (caller <-> agent dialogue or mentioned peers)
		if (m.sender_id === agentId || m.sender_id === triggerMessage.sender_id) {
			score += 2.2 * decay;
		} else if (triggerMentions.has(m.sender_id)) {
			score += 1.8 * decay;
		}

		// Interactive cards that are recent get a small boost so agent stays aware
		if (m.type === "draw" || m.type === "poll" || m.type === "secret_room") {
			score += 1.4 * decay;
		}

		scores.set(m.message_id, score);
	}

	// 5. Budgeted selection
	const chosen = new Set<string>();
	let charBudget = 0;
	const addIfFits = (m: ConversationMessage, force: boolean) => {
		if (chosen.has(m.message_id)) return;
		const len = (renderedMap.get(m.message_id)?.body.length ?? m.content.length) + 32;
		if (!force && (chosen.size >= maxMessages || charBudget + len > maxChars)) return;
		chosen.add(m.message_id);
		charBudget += len;
	};

	for (const m of sorted) {
		if (mandatoryIds.has(m.message_id)) addIfFits(m, true);
	}

	const optional = sorted
		.filter((m) => !chosen.has(m.message_id) && m.seq <= triggerMessage.seq && (scores.get(m.message_id) ?? 0) > 0.35)
		.sort((a, b) => (scores.get(b.message_id) ?? 0) - (scores.get(a.message_id) ?? 0));

	for (const m of optional) {
		addIfFits(m, false);
		if (chosen.size >= maxMessages || charBudget >= maxChars) break;
	}

	return sorted.filter((m) => chosen.has(m.message_id));
}

export function buildAgentContext(input: BuildAgentContextInput): LlmChatMessage[] {
	const membersById = new Map<string, ContextMember>();
	for (const m of input.members) membersById.set(m.user_id, m);

	const selected = selectAttentionMessages(
		input.candidates,
		input.triggerMessage,
		input.agentId,
		membersById,
		input.maxMessages ?? 22,
		input.maxChars ?? 4800,
	);

	// Sort members deterministically so the static system prefix maximizes DeepSeek prefix-cache hits
	const sortedMembers = [...input.members].sort((a, b) => a.user_id.localeCompare(b.user_id));
	const humanNames = sortedMembers
		.filter((m) => m.principal_type !== "agent")
		.map((m) => `${m.display_name?.trim() || m.user_id}(id:${m.user_id})`);
	const otherAgentNames = sortedMembers
		.filter((m) => m.principal_type === "agent" && m.user_id !== input.agentId)
		.map((m) => `@${m.display_name?.trim() || m.user_id}(id:${m.user_id})`);

	// Static prefix (stable across turns for the same agent + group + host state)
	const systemLines: string[] = [
		`你是 StratChat 中的成员「${input.agentName}」(id:${input.agentId})。`,
		input.personaPrompt,
		"回复要求：像真实群友一样自然简洁，不要自称 AI 语言模型，不要在回复开头自己加「[名字]:」前缀，直接输出你要说的话。通常 1～4 句话即可，除非对方明确需要详细展开。",
	];

	if (input.isDealer) {
		const skillsSummary =
			input.hostContext?.availableSkillsSummary ||
			"- werewolf（狼人杀主持技能）：标准狼人杀全流程主持\n- undercover（谁是卧底主持技能）：谁是卧底全流程主持\n- avalon（阿瓦隆主持技能）：阿瓦隆标准全流程主持";
		systemLines.push(
			"工具能力：你是官方「游戏荷官」，拥有完整的主持工具箱：开启主持(start_hosting)、加载游戏技能(load_game_skill)、保存主持记事本(update_host_state)、设置观察席/出局名单(set_game_observers)、保持主群静默(stay_silent)、结束主持(end_hosting)、发起抽签(create_draw)、发起投票(create_poll)、创建限时神秘小群(create_secret_room)、在神秘小群内发言(send_secret_room_message)。你只负责主持裁判，自己绝不参与抽签或投票。",
			`可用内置游戏技能（调用 start_hosting 或 load_game_skill 加载）：\n${skillsSummary}`,
			"信息保密红线：作为荷官你能看到不公示抽签卡片的全员底牌与各神秘小群记录（上帝视角）。在游戏正式结束揭晓前，严禁在主群以任何方式（含点评、总结、提示或玩笑）透露或暗示任何人的身份、词组、刀口、用药或查验结果。",
		);
		if (input.hostContext?.skillInstructions) {
			systemLines.push(input.hostContext.skillInstructions);
		}
		if (input.hostContext?.isActiveHost) {
			systemLines.push(
				`【主持模式进行中】你当前正在主持本群游戏：「${input.hostContext.goal || "群活动"}」。\n` +
					"- 系统会自动把本群所有玩家发言、抽签进度、投票进度、密室回复以及 60 秒无动静时钟心跳推送给你，你无需手动注册任何等待。\n" +
					"- 每次关键阶段变更或收到玩家行动结果后，务必调用 update_host_state 更新主持记事本。\n" +
					"- 若本轮条件尚未齐（如投票/抽签还在进行、群友闲聊插话），或你刚在密室内发完消息且主群需保持安静，请直接调用 stay_silent 结束本轮，不要往主群刷屏。\n" +
					"- 发起抽签/投票/密室卡片时，务必把主群说明文案填进工具的 intro_message 参数（系统会先发说明文案，再发卡片）；如果 intro_message 已经把话说完，发完卡后调用 stay_silent 即可，避免在卡片后面重复说一遍。\n" +
					"- 发起身份/词卡类抽签时务必设置 is_public: false 且标题不剧透；需要玩家 Agent 参与抽签或投票时，务必在卡片中 @ 对应 Agent 并传入 mention_user_ids。\n" +
					"- 游戏全部结束并揭晓复盘后，调用 end_hosting 退出主持模式。",
			);
		} else if (input.hostContext?.canStartHosting) {
			systemLines.push(
				"【主持能力】当群友 @ 你组织一场桌游或群活动时，请先调用 start_hosting 开启主持模式（狼人杀传 skill_id: \"werewolf\"，谁是卧底传 skill_id: \"undercover\"，阿瓦隆传 skill_id: \"avalon\"），严格按加载后的技能流程发牌并记录状态。",
			);
		}
	} else {
		systemLines.push(
			"工具能力：你是群聊互动成员，拥有基础互动工具：参与投票(vote_poll)与在受邀神秘小群内发言(send_secret_room_message)。抽签卡片 @ 到你时系统会自动帮你完成抽签。",
			"信息保密红线：不公示抽签卡片中你抽到的内容是你独享的私密底牌，绝不能在群公屏直接说出原词、包含原字或自曝隐藏身份；游戏发言描述时只用间接特征，不要复述上下文里的系统标注。",
		);
	}

	if (input.conversationType === "group") {
		systemLines.push(
			`当前群聊：「${input.groupTitle || "群聊"}」。`,
			`真人成员：${humanNames.join("、") || "无"}。`,
			otherAgentNames.length > 0
				? `群内其他 Agent：${otherAgentNames.join("、")}。`
				: "群内没有其他 Agent。",
		);
		if (input.hop <= 1) {
			systemLines.push(
				"联动权限：你是被群友直接呼叫的。如果你认为有必要请教或联动群内其他 Agent，可以在回复中用「@Agent名称」点名他们（仅在确实需要时使用，不要无故点名）。",
			);
		} else {
			systemLines.push(
				"联动限制：本次你是被群内其他 Agent 呼叫的。请直接给出你的观点并收尾，禁止在回复中「@」任何其他 Agent。",
			);
		}
	} else {
		const peer = sortedMembers.find((m) => m.user_id !== input.agentId);
		systemLines.push(`当前你正在与「${peer?.display_name?.trim() || "好友"}」进行 1v1 私聊。`);
	}

	const out: LlmChatMessage[] = [{ role: "system", content: systemLines.join("\n\n") }];

	let prevSeq: number | null = null;
	for (const msg of selected) {
		if (prevSeq !== null && msg.seq - prevSeq > 1) {
			out.push({
				role: "user",
				content: `[…省略 ${msg.seq - prevSeq - 1} 条无关群聊…]`,
			});
		}
		prevSeq = msg.seq;

		const rendered = renderMessageTextForAgent(msg, membersById);
		if (msg.sender_id === input.agentId) {
			out.push({ role: "assistant", content: rendered.body });
			continue;
		}
		const sender = membersById.get(msg.sender_id);
		const tag = sender?.principal_type === "agent" ? "Agent" : "真人";
		const name = sender?.display_name?.trim() || msg.sender_id;
		const meta = parseMeta(msg.metadata_json);
		const quote = typeof meta.quote === "string" && meta.quote ? ` (回复「${meta.quote}」)` : "";
		out.push({
			role: "user",
			content: `[${name} (${tag}) ${formatClock(msg.created_at)}]${quote}: ${rendered.body}`,
		});
	}

	// Dynamic per-turn context goes at the tail so the static system prefix stays cacheable
	const dynamicTailLines: string[] = [];
	if (input.isDealer && input.hostContext?.stateJson) {
		dynamicTailLines.push(
			`【当前主持记事本（持久化状态，以此处为准）】\n${input.hostContext.stateJson}`,
		);
	}
	if (input.isDealer && input.hostContext?.observerNames && input.hostContext.observerNames.length > 0) {
		dynamicTailLines.push(
			`【本局观察者（只读围观，绝不计入玩家人数、不发牌、不点名发言、不放进投票选项）】：${input.hostContext.observerNames.join("、")}`,
		);
	}
	if (input.isDealer && input.hostContext?.pendingWaitsSummary) {
		dynamicTailLines.push(`【当前进行中的监听等待】\n${input.hostContext.pendingWaitsSummary}`);
	}
	if (input.secretRooms && input.secretRooms.length > 0) {
		const blocks: string[] = [];
		for (const sr of input.secretRooms) {
			const participants = (sr.room.members ?? [])
				.map((uid) => memberLabel(uid, membersById))
				.join("、");
			const ended = Date.now() >= sr.room.expires_at ? "已结束" : "进行中";
			const lines = sr.messages.slice(-15).map((m) => {
				const who = memberLabel(m.sender_id, membersById);
				return `  - [${who} ${formatClock(m.created_at)}]: ${m.content}`;
			});
			blocks.push(
				`神秘小群 room_id=${sr.room.room_id}「${sr.room.title}」（${ended}，成员：${participants}）：\n${
					lines.length ? lines.join("\n") : "  （暂无发言）"
				}`,
			);
		}
		dynamicTailLines.push(
			"【仅你可见的神秘小群记录】以下是你受邀参与的神秘小群内部讨论（未受邀成员看不到）。在主群发言时请像真人群友一样自己拿捏分寸，不要轻易把小群里的秘密直接泄露给外人：\n" +
				blocks.join("\n"),
		);
	}
	if (input.hostContext?.eventNotice) {
		dynamicTailLines.push(`【系统事件提示】${input.hostContext.eventNotice}`);
	}
	if (input.isDealer && input.hostContext?.eventNotice) {
		dynamicTailLines.push(
			"本次由系统主持事件自动唤醒你，请严格按照已加载的游戏技能流程推进下一阶段（可正常调用工具与 @ 对应玩家/Agent）。",
		);
	} else {
		const caller = membersById.get(input.triggerMessage.sender_id);
		const callerName = caller?.display_name?.trim() || "群友";
		const callerIsAgent = caller?.principal_type === "agent";
		dynamicTailLines.push(
			callerIsAgent
				? `本次由 Agent「${callerName}」触发你，请直接回应并收尾，不要再 @ 其他 Agent。`
				: `本次由「${callerName}」的最新消息触发你回复，请直接回应。`,
		);
	}

	out.push({
		role: "user",
		content: `[系统上下文补充]\n${dynamicTailLines.join("\n\n")}`,
	});

	return out;
}
