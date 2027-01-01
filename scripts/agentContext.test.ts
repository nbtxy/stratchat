import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationMessage } from "../src/shared/protocol.ts";
import { buildAgentContext, selectAttentionMessages } from "../src/worker/lib/agentContext.ts";
import { callAgentLLM, getAgentTools, resolveAgentModel, sanitizeAgentReply } from "../src/worker/lib/agentRuntime.ts";
import { getDealerSkill } from "../src/worker/lib/dealerSkills.ts";

function makeMsg(
	seq: number,
	sender_id: string,
	content: string,
	extra: Partial<ConversationMessage> = {},
): ConversationMessage {
	return {
		seq,
		message_id: `msg_${seq}`,
		client_msg_id: `c_${seq}`,
		conversation_id: "cnv_1",
		sender_id,
		sender_type: sender_id.startsWith("agt_") ? "agent" : "user",
		type: "text",
		content,
		created_at: 1_700_000_000_000 + seq * 10_000,
		...extra,
	};
}

const members = [
	{ user_id: "u_alice", display_name: "Alice", principal_type: "user" },
	{ user_id: "u_bob", display_name: "Bob", principal_type: "user" },
	{ user_id: "agt_1", display_name: "军师", principal_type: "agent" },
	{ user_id: "agt_2", display_name: "吐槽官", principal_type: "agent" },
];

test("attention selector recalls old reply ancestor, topic match, and inserts gap markers", () => {
	const candidates: ConversationMessage[] = [
		makeMsg(1, "u_alice", "周六去吃潮汕牛肉火锅怎么样？"),
		makeMsg(2, "u_bob", "好啊，记得提前订位"),
	];
	// Insert 30 unrelated chatter messages
	for (let s = 3; s <= 32; s++) {
		candidates.push(makeMsg(s, "u_bob", `无关水群消息编号 ${s}`));
	}
	const trigger = makeMsg(33, "u_alice", "@军师 刚才说的潮汕牛肉火锅你觉得行不行？", {
		metadata_json: JSON.stringify({ reply_to: "msg_1", mentions: ["agt_1"] }),
	});
	candidates.push(trigger);

	const selected = selectAttentionMessages(
		candidates,
		trigger,
		"agt_1",
		new Map(members.map((m) => [m.user_id, m])),
		10,
		4000,
	);
	assert.ok(selected.some((m) => m.seq === 1), "must recall reply ancestor seq 1");
	assert.ok(selected.some((m) => m.seq === 33), "must include trigger seq 33");
	assert.ok(selected.length <= 10, "respects message budget");

	const llmMsgs = buildAgentContext({
		agentId: "agt_1",
		agentName: "军师",
		personaPrompt: "你是军师。",
		conversationType: "group",
		groupTitle: "周末聚餐群",
		members,
		candidates,
		triggerMessage: trigger,
		hop: 1,
		secretRooms: [
			{
				room: {
					room_id: "srm_1",
					creator_id: "u_alice",
					title: "神秘小群",
					expires_at: Date.now() + 600_000,
					created_at: Date.now(),
					can_enter: true,
					members: ["u_alice", "agt_1"],
					message_count: 1,
				},
				messages: [
					{
						seq: 1,
						room_id: "srm_1",
						conversation_id: "cnv_1",
						message_id: "sm_1",
						client_msg_id: "sc_1",
						sender_id: "u_alice",
						content: "其实我更想吃日料，别直接告诉Bob",
						created_at: Date.now(),
					},
				],
			},
		],
	});

	assert.equal(llmMsgs[0].role, "system");
	assert.match(llmMsgs[0].content ?? "", /联动权限/);
	const tailContent = llmMsgs[llmMsgs.length - 1].content ?? "";
	assert.match(tailContent, /神秘小群/);
	assert.match(tailContent, /其实我更想吃日料/);
	assert.ok(
		llmMsgs.some((m) => (m.content ?? "").includes("省略") && (m.content ?? "").includes("无关群聊")),
		"should insert gap marker between non-contiguous messages",
	);
});

test("hop=2 system prompt forbids mentioning other agents", () => {
	const trigger = makeMsg(5, "agt_1", "@吐槽官 你来评价一下", {
		metadata_json: JSON.stringify({ agent_hop_count: 1, mentions: ["agt_2"] }),
	});
	const llmMsgs = buildAgentContext({
		agentId: "agt_2",
		agentName: "吐槽官",
		personaPrompt: "你是吐槽官。",
		conversationType: "group",
		groupTitle: "测试群",
		members,
		candidates: [trigger],
		triggerMessage: trigger,
		hop: 2,
	});
	assert.match(llmMsgs[0].content ?? "", /禁止在回复中「@」任何其他 Agent/);
});

test("buildAgentContext keeps static system prefix identical across turns for prefix caching", () => {
	const msgA = makeMsg(10, "usr_a", "大家抽完了吗");
	const msgB = makeMsg(11, "usr_b", "我也抽完了");
	const ctx1 = buildAgentContext({
		agentId: "agt_1",
		agentName: "推理官",
		personaPrompt: "你是推理官。",
		conversationType: "group",
		groupTitle: "游戏群",
		members,
		candidates: [msgA],
		triggerMessage: msgA,
		hop: 1,
		hostContext: { isActiveHost: true, canStartHosting: false, goal: "谁是卧底", eventNotice: "步骤1" },
	});
	const ctx2 = buildAgentContext({
		agentId: "agt_1",
		agentName: "推理官",
		personaPrompt: "你是推理官。",
		conversationType: "group",
		groupTitle: "游戏群",
		members: [...members].reverse(),
		candidates: [msgA, msgB],
		triggerMessage: msgB,
		hop: 1,
		hostContext: { isActiveHost: true, canStartHosting: false, goal: "谁是卧底", eventNotice: "步骤2" },
	});
	assert.equal(ctx1[0].content, ctx2[0].content);
	assert.match(ctx2[ctx2.length - 1].content ?? "", /步骤2/);
});

test("callAgentLLM preserves non-null content, reasoning_content, and completes multi-round host tool flow", async () => {
	const originalFetch = globalThis.fetch;
	const capturedBodies: Array<Record<string, unknown>> = [];
	let callIndex = 0;

	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		capturedBodies.push(body);
		callIndex++;

		if (callIndex === 1) {
			return new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: null,
								reasoning_content: "需要先开启主持模式",
								tool_calls: [
									{
										id: "call_1",
										type: "function",
										function: {
											name: "start_hosting",
											arguments: JSON.stringify({ goal: "谁是卧底" }),
										},
									},
								],
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		if (callIndex === 2) {
			return new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: "",
								tool_calls: [
									{
										id: "call_2",
										type: "function",
										function: {
											name: "create_draw",
											arguments: JSON.stringify({
												title: "本局词卡",
												items: ["苹果", "苹果", "梨"],
												is_public: false,
											}),
										},
									},
								],
							},
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response(
			JSON.stringify({
				choices: [{ message: { content: "大家快来抽词卡，抽完我们开始第一轮描述！" } }],
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	}) as typeof fetch;

	try {
		const executed: string[] = [];
		const reply = await callAgentLLM(
			{ AGENT_API_KEY: "test_key", AGENT_MODEL: "deepseek-flash" } as unknown as Env,
			[{ role: "user", content: "@主持 组织一场谁是卧底" }],
			{
				tools: getAgentTools(true, { isDealer: true, canStartHosting: true, isActiveHost: false }),
				maxRounds: 6,
				executeTool: async (name) => {
					executed.push(name);
					if (name === "start_hosting") return { ok: true, session_id: "hst_1" };
					if (name === "create_draw") return { ok: true, draw_id: "drw_1" };
					return { ok: true };
				},
			},
		);

		assert.deepEqual(executed, ["start_hosting", "create_draw"]);
		assert.equal(reply, "大家快来抽词卡，抽完我们开始第一轮描述！");

		const round2Msgs = capturedBodies[1].messages as Array<Record<string, unknown>>;
		const assistantMsg = round2Msgs.find((m) => m.role === "assistant");
		const toolMsg = round2Msgs.find((m) => m.role === "tool");
		assert.equal(assistantMsg?.content, "");
		assert.equal(assistantMsg?.reasoning_content, "需要先开启主持模式");
		assert.equal(toolMsg?.name, "start_hosting");
		assert.equal(toolMsg?.tool_call_id, "call_1");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("sanitizeAgentReply strips leaked DeepSeek DSML tool_calls markup", () => {
	const leaked = `<｜｜DSML｜｜tool_calls>\n<｜｜DSML｜｜invoke name="set_step_wait">\n<｜｜DSML｜｜parameter name="wait_type" string="true">secret_room</｜｜DSML｜｜parameter>\n</｜｜DSML｜｜invoke>\n</｜｜DSML｜｜tool_calls>`;
	assert.equal(sanitizeAgentReply(leaked), null);
	assert.equal(
		sanitizeAgentReply(`天黑请闭眼！\n${leaked}`),
		"天黑请闭眼！",
	);
});

test("ordinary Agents only get basic tools while Game Dealer gets full toolkit, skills, notepad, and pro model", () => {
	const basicTools = getAgentTools(true, { isDealer: false }).map((t) => t.function.name);
	assert.deepEqual(basicTools, ["vote_poll", "send_secret_room_message"]);

	const dealerTools = getAgentTools(true, {
		isDealer: true,
		canStartHosting: true,
		isActiveHost: true,
	}).map((t) => t.function.name);
	assert.ok(dealerTools.includes("load_game_skill"));
	assert.ok(dealerTools.includes("update_host_state"));
	assert.ok(dealerTools.includes("stay_silent"));
	assert.ok(!dealerTools.includes("set_step_wait"));
	assert.ok(dealerTools.includes("create_secret_room"));

	const fakeEnv = {
		AGENT_PRO_MODEL: "deepseek-v4-pro",
		AGENT_FLASH_MODEL: "deepseek-flash",
	} as unknown as Env;
	assert.equal(resolveAgentModel(fakeEnv, true), "deepseek-v4-pro");
	assert.equal(resolveAgentModel(fakeEnv, false), "deepseek-flash");

	const msg = makeMsg(20, "u_alice", "开始狼人杀");
	const dealerCtx = buildAgentContext({
		agentId: "agt_1",
		agentName: "游戏荷官",
		personaPrompt: "你是官方游戏荷官。",
		conversationType: "group",
		groupTitle: "狼人杀局",
		members,
		candidates: [msg],
		triggerMessage: msg,
		hop: 1,
		isDealer: true,
		hostContext: {
			isActiveHost: true,
			canStartHosting: false,
			goal: "6人狼人杀",
			skillId: "werewolf",
			skillInstructions: getDealerSkill("werewolf")?.instructions,
			stateJson: JSON.stringify({ game: "werewolf", day: 1, phase: "night_wolf" }),
		},
	});
	assert.match(dealerCtx[0].content ?? "", /已加载技能：狼人杀标准主持流程/);
	assert.match(dealerCtx[dealerCtx.length - 1].content ?? "", /当前主持记事本/);
	assert.match(dealerCtx[dealerCtx.length - 1].content ?? "", /night_wolf/);
	assert.match(getDealerSkill("avalon")?.instructions ?? "", /阿瓦隆（Avalon）标准主持流程/);
});
