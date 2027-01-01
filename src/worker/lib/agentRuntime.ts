import type { Env } from "../env";
import type { LlmChatMessage, LlmToolCall } from "./agentContext";

const DEFAULT_API_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_PRO_MODEL = "deepseek-v4-pro";
const DEFAULT_FLASH_MODEL = "deepseek-flash";

export function resolveAgentModel(env: Env, isDealer: boolean): string {
	if (isDealer) {
		return env.AGENT_PRO_MODEL?.trim() || env.AGENT_MODEL?.trim() || DEFAULT_PRO_MODEL;
	}
	return env.AGENT_FLASH_MODEL?.trim() || DEFAULT_FLASH_MODEL;
}

export interface LlmToolDefinition {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export function getAgentTools(
	isGroup: boolean,
	options?: { isDealer?: boolean; canStartHosting?: boolean; isActiveHost?: boolean },
): LlmToolDefinition[] {
	const isDealer = Boolean(options?.isDealer);

	// Ordinary chat/player Agents: basic interaction only (vote_poll + secret room reply)
	if (!isDealer) {
		const basicTools: LlmToolDefinition[] = [
			{
				type: "function",
				function: {
					name: "vote_poll",
					description: "参与一张投票卡片，投出你的单选选项。",
					parameters: {
						type: "object",
						properties: {
							poll_id: { type: "string", description: "投票卡片的 poll_id，例如 pol_xxx" },
							option_index: {
								type: "integer",
								minimum: 0,
								description: "选项下标 index（从 0 开始）",
							},
						},
						required: ["poll_id", "option_index"],
					},
				},
			},
		];
		if (isGroup) {
			basicTools.push({
				type: "function",
				function: {
					name: "send_secret_room_message",
					description: "在你受邀参与且尚未过期的限时神秘小群内发送一条纯文字消息。",
					parameters: {
						type: "object",
						properties: {
							room_id: { type: "string", description: "神秘小群的 room_id，例如 srm_xxx" },
							content: { type: "string", description: "要在神秘小群内发送的文字消息" },
						},
						required: ["room_id", "content"],
					},
				},
			});
		}
		return basicTools;
	}

	// Official Game Dealer Agent: full hosting & game management toolkit
	const tools: LlmToolDefinition[] = [
		{
			type: "function",
			function: {
				name: "create_draw",
				description:
					"发起一张新的不放回抽签卡片（至少 2 个签项）。若需要群内其他 Agent 参与抽签，请在标题中 @ 对应 Agent 或传入 mention_user_ids，系统会立即为被 @ 的 Agent 自动完成抽签。",
				parameters: {
					type: "object",
					properties: {
						title: {
							type: "string",
							description: "抽签标题，最多 80 字（严禁剧透词语/身份；可包含 @群成员）",
						},
						items: {
							type: "array",
							items: { type: "string" },
							minItems: 2,
							maxItems: 100,
							description: "签池列表，每个签只能被一个人抽走",
						},
						is_public: {
							type: "boolean",
							description: "是否公示抽签结果（身份/词卡类游戏必须为 false）",
						},
						mention_user_ids: {
							type: "array",
							items: { type: "string" },
							description: "需要参与本次抽签的成员 user_id 列表（尤其是需要自动抽签的玩家 Agent）",
						},
						intro_message: {
							type: "string",
							description:
								"发卡前先发到主群的说明文案（强烈建议填写，例如「新局开始，请大家抽取身份牌！」）。系统会先发这条说明，再紧接着发出抽签卡片。",
						},
					},
					required: ["title", "items", "is_public"],
				},
			},
		},
		{
			type: "function",
			function: {
				name: "create_poll",
				description:
					"发起一张新的单选投票卡片（2 到 20 个选项），可选择实名或匿名。若需要群内其他 Agent 参与投票，请在标题中 @ 对应 Agent 或传入 mention_user_ids，系统会唤醒他们结合上下文自主投票。",
				parameters: {
					type: "object",
					properties: {
						title: {
							type: "string",
							description: "投票主题，最多 80 字（可包含 @群成员）",
						},
						options: {
							type: "array",
							items: { type: "string" },
							minItems: 2,
							maxItems: 20,
							description: "投票选项列表",
						},
						is_anonymous: {
							type: "boolean",
							description: "是否匿名投票（true=匿名，全员投完后统一开票；false=实名展示投票人）",
						},
						expected_voters: {
							type: "integer",
							minimum: 1,
							maximum: 100,
							description:
								"匿名投票时的预计投票总人数（达到该人数后统一开票，例如阿瓦隆 3 人出任务则填 3；不填则默认按被 @ 人数或全群参与人数计算）",
						},
						mention_user_ids: {
							type: "array",
							items: { type: "string" },
							description: "需要参与本次投票的成员 user_id 列表（尤其是需要自主投票的玩家 Agent）",
						},
						intro_message: {
							type: "string",
							description:
								"发卡前先发到主群的说明文案（强烈建议填写，例如「白天发言结束，请大家投票放逐怀疑对象！」）。系统会先发这条说明，再紧接着发出投票卡片。",
						},
					},
					required: ["title", "options", "is_anonymous"],
				},
			},
		},
	];

	if (isGroup) {
		tools.push(
			{
				type: "function",
				function: {
					name: "create_secret_room",
					description:
						"在当前群聊中创建一张限时神秘小群卡片，仅指定成员可进入，其他人看不到名单。需要你在小群里发消息引导时请把自己也加入 member_user_ids。",
					parameters: {
						type: "object",
						properties: {
							title: { type: "string", description: "神秘小群名称，最多 80 字" },
							member_user_ids: {
								type: "array",
								items: { type: "string" },
								minItems: 1,
								description: "允许进入的群成员 user_id 列表（如 usr_xxx 或 agt_xxx）",
							},
							duration_minutes: {
								type: "integer",
								minimum: 1,
								maximum: 1440,
								description: "有效时长（分钟，1-1440）",
							},
							intro_message: {
								type: "string",
								description:
									"建密室前先发到主群的氛围/阶段公告（可选，例如「天黑请闭眼，进入第 1 夜！」；绝不可透露密室成员身份）。系统会先发这条公告，再发出密室卡片。",
							},
						},
						required: ["title", "member_user_ids", "duration_minutes"],
					},
				},
			},
			{
				type: "function",
				function: {
					name: "send_secret_room_message",
					description: "在你受邀参与且尚未过期的限时神秘小群内发送一条纯文字消息（可 @ 小群内的玩家 Agent 触发其立即回复）。",
					parameters: {
						type: "object",
						properties: {
							room_id: { type: "string", description: "神秘小群的 room_id，例如 srm_xxx" },
							content: { type: "string", description: "要在神秘小群内发送的文字消息" },
						},
						required: ["room_id", "content"],
					},
				},
			},
		);

		if (options?.canStartHosting && !options?.isActiveHost) {
			tools.push({
				type: "function",
				function: {
					name: "start_hosting",
					description:
						"开启本群游戏主持模式，激活群事件监听、持久化记事本与超时提醒。如果是狼人杀或谁是卧底，请同时传入对应的 skill_id 加载标准主持流程。",
					parameters: {
						type: "object",
						properties: {
							goal: { type: "string", description: "主持的游戏/活动名称，如「6人狼人杀」「4人谁是卧底」" },
							skill_id: {
								type: "string",
								enum: ["werewolf", "undercover", "avalon"],
								description:
									"可选：加载官方内置游戏主持技能（werewolf=狼人杀，undercover=谁是卧底，avalon=阿瓦隆）",
							},
							max_duration_minutes: {
								type: "integer",
								minimum: 5,
								maximum: 240,
								description: "主持最长持续分钟数，默认 120 分钟",
							},
						},
						required: ["goal"],
					},
				},
			});
		}
		if (options?.isActiveHost || options?.canStartHosting) {
			tools.push(
				{
					type: "function",
					function: {
						name: "load_game_skill",
						description:
							"加载或切换官方内置的游戏主持技能（狼人杀 / 谁是卧底 / 阿瓦隆），加载后该技能规则会持久生效至本局结束。",
						parameters: {
							type: "object",
							properties: {
								skill_id: {
									type: "string",
									enum: ["werewolf", "undercover", "avalon"],
									description: "技能 ID：werewolf=狼人杀，undercover=谁是卧底，avalon=阿瓦隆",
								},
							},
							required: ["skill_id"],
						},
					},
				},
				{
					type: "function",
					function: {
						name: "update_host_state",
						description:
							"更新并持久化「主持记事本」（如当前阶段、天数、玩家身份、存活名单、女巫药水、夜间刀口/查验记录等）。每次关键阶段变化必须及时保存；players 中 alive=false 的出局玩家会自动解锁上帝视角围观。",
						parameters: {
							type: "object",
							properties: {
								state: {
									type: "object",
									description: "完整的结构化游戏状态 JSON 对象（覆盖保存）",
								},
							},
							required: ["state"],
						},
					},
				},
				{
					type: "function",
					function: {
						name: "set_game_observers",
						description:
							"将声明不参与本局游戏的围观成员加入观察席（上帝视角只读），或标记已淘汰出局的玩家（解锁其上帝视角围观权限）。",
						parameters: {
							type: "object",
							properties: {
								add_observer_ids: {
									type: "array",
									items: { type: "string" },
									description: "加入上帝视角观察席的非玩家成员 user_id 列表",
								},
								eliminated_user_ids: {
									type: "array",
									items: { type: "string" },
									description: "已淘汰出局的玩家 user_id 列表",
								},
							},
						},
					},
				},
				{
					type: "function",
					function: {
						name: "stay_silent",
						description:
							"当本轮无需向主群发送任何文字消息时调用（例如：抽签或投票还没齐、群友闲聊插话无需干预、或你刚刚已通过 send_secret_room_message 在密室内回复/催促且主群需要保持安静）。调用后本次回合立即结束，不会向主群发消息。",
						parameters: {
							type: "object",
							properties: {
								reason: {
									type: "string",
									description: "简短说明静默原因（仅内部日志，不会发到群里）",
								},
							},
						},
					},
				},
			);
		}
		if (options?.isActiveHost) {
			tools.push({
				type: "function",
				function: {
					name: "end_hosting",
					description: "游戏全部结束并公布复盘结果后调用，关闭群事件监听并清理所有超时提醒。",
					parameters: {
						type: "object",
						properties: {
							summary: { type: "string", description: "简短结语（可选）" },
						},
					},
				},
			});
		}
	}

	return tools;
}

export type AgentToolExecutor = (
	name: string,
	args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Strip leaked DeepSeek DSML / internal tool-call markup from model text output. */
export function sanitizeAgentReply(raw: string | null | undefined): string | null {
	if (!raw) return null;
	// Match single or repeated fullwidth '｜' (\uFF5C) and ASCII '|' DSML tags
	const cleaned = raw
		.replace(/<[|｜]+DSML[|｜]+tool_calls>[\s\S]*?<\/[|｜]+DSML[|｜]+tool_calls>/gi, "")
		.replace(/<[|｜]+DSML[|｜]+function_calls>[\s\S]*?<\/[|｜]+DSML[|｜]+function_calls>/gi, "")
		.replace(/<\/?[|｜]+DSML[|｜]+[^>]*>/gi, "")
		.trim();
	return cleaned || null;
}

export async function callAgentLLM(
	env: Env,
	initialMessages: LlmChatMessage[],
	options?: {
		model?: string;
		tools?: LlmToolDefinition[];
		executeTool?: AgentToolExecutor;
		maxRounds?: number;
	},
): Promise<string | null> {
	const apiKey = env.AGENT_API_KEY?.trim();
	if (!apiKey) {
		console.warn("agent_llm_skipped: AGENT_API_KEY is not configured");
		return null;
	}
	const baseUrl = (env.AGENT_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
	const model = options?.model?.trim() || env.AGENT_MODEL?.trim() || DEFAULT_PRO_MODEL;
	const tools = options?.tools;
	const executeTool = options?.executeTool;
	const maxRounds = Math.max(1, options?.maxRounds ?? 3);

	const messages: LlmChatMessage[] = [...initialMessages];
	let executedTools = 0;
	let nudgedEmptyReply = false;

	for (let round = 0; round < maxRounds; round++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 60_000);
		try {
			const allowTools = Boolean(
				tools && tools.length > 0 && executeTool && round < maxRounds - 1 && !nudgedEmptyReply,
			);
			const body: Record<string, unknown> = {
				model,
				messages,
				temperature: 0.7,
				max_tokens: 4096,
			};
			// On final round (or after empty-reply nudge), omit tools so model produces a concise natural text reply
			if (allowTools) {
				body.tools = tools;
				body.tool_choice = "auto";
			}

			const res = await fetch(`${baseUrl}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify(body),
				signal: controller.signal,
			});
			if (!res.ok) {
				const errText = await res.text().catch(() => "");
				console.error("agent_llm_http_error", { round, status: res.status, model, errText });
				return null;
			}
			const json = (await res.json()) as {
				choices?: Array<{
					finish_reason?: string | null;
					message?: {
						content?: string | null;
						reasoning_content?: string | null;
						tool_calls?: LlmToolCall[];
					};
				}>;
				usage?: {
					prompt_tokens?: number;
					completion_tokens?: number;
					prompt_cache_hit_tokens?: number;
					prompt_cache_miss_tokens?: number;
					prompt_tokens_details?: { cached_tokens?: number };
				};
			};
			const choice0 = json.choices?.[0];
			if (json.usage) {
				const promptTokens = json.usage.prompt_tokens ?? 0;
				const cacheHit =
					json.usage.prompt_cache_hit_tokens ??
					json.usage.prompt_tokens_details?.cached_tokens ??
					0;
				const cacheMiss =
					json.usage.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cacheHit);
				const hitRate = promptTokens > 0 ? `${Math.round((cacheHit / promptTokens) * 100)}%` : "0%";
				console.log("agent_llm_usage", {
					round,
					model,
					finish_reason: choice0?.finish_reason ?? null,
					tool_calls: choice0?.message?.tool_calls?.length ?? 0,
					content_len: choice0?.message?.content?.length ?? 0,
					prompt_tokens: promptTokens,
					cache_hit: cacheHit,
					cache_miss: cacheMiss,
					hit_rate: hitRate,
					completion_tokens: json.usage.completion_tokens ?? 0,
				});
			}
			const assistantMsg = choice0?.message;
			if (!assistantMsg) return null;

			const toolCalls = assistantMsg.tool_calls;
			if (Array.isArray(toolCalls) && toolCalls.length > 0 && executeTool && allowTools) {
				const callsToRun = toolCalls.slice(0, 5);
				const assistantRecord: LlmChatMessage = {
					role: "assistant",
					content: assistantMsg.content ?? "",
					tool_calls: callsToRun,
				};
				if (typeof assistantMsg.reasoning_content === "string") {
					assistantRecord.reasoning_content = assistantMsg.reasoning_content;
				}
				messages.push(assistantRecord);
				let requestedSilence = false;
				for (const call of callsToRun) {
					let args: Record<string, unknown> = {};
					try {
						const parsed = JSON.parse(call.function.arguments || "{}");
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							args = parsed as Record<string, unknown>;
						}
					} catch {
						args = {};
					}
					let result: Record<string, unknown>;
					try {
						result = await executeTool(call.function.name, args);
					} catch (err) {
						result = {
							ok: false,
							error: err instanceof Error ? err.message : "tool_failed",
						};
					}
					if (result.silent === true) requestedSilence = true;
					executedTools++;
					console.log("agent_tool_exec", {
						round,
						tool: call.function.name,
						ok: result.ok ?? true,
						error: result.error ?? undefined,
					});
					messages.push({
						role: "tool",
						tool_call_id: call.id,
						name: call.function.name,
						content: JSON.stringify(result),
					});
				}
				if (requestedSilence) return null;
				continue;
			}

			const content = sanitizeAgentReply(assistantMsg.content);
			if (content) {
				if (/^\[?SILENT\]?$/i.test(content)) return null;
				return content;
			}

			// If tools were executed (or the model leaked raw DSML tool markup on a tool-less round),
			// give it one final text-only turn to announce the step cleanly in natural language.
			const leakedMarkup = Boolean(assistantMsg.content?.trim()) && !content;
			if ((executedTools > 0 || leakedMarkup) && !nudgedEmptyReply && round < maxRounds - 1) {
				nudgedEmptyReply = true;
				messages.push({
					role: "user",
					content:
						"本轮不再调用任何工具。请直接用自然中文向群里发送一条简短清晰的文字消息说明当前进度或下一步安排，禁止输出任何工具调用标签或代码。",
				});
				continue;
			}
			return null;
		} catch (err) {
			console.error("agent_llm_fetch_error", { round, err });
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	return null;
}
