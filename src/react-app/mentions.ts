import type { Conversation } from "./models";

type Member = Conversation["members"][number];

export interface MentionTarget {
	id: string;
	displayName: string;
	avatarUrl?: string | null;
	principalType?: string;
	isAll?: boolean;
}

export interface ActiveMention {
	start: number;
	end: number;
	query: string;
}

const ALL_TOKENS = ["所有人", "all"];

export function activeMentionQuery(text: string, cursor: number): ActiveMention | null {
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	const before = text.slice(0, safeCursor);
	const match = before.match(/(?:^|\s)@([^\s@]*)$/);
	if (!match) return null;
	const query = match[1];
	const atPos = safeCursor - query.length - 1;
	if (atPos < 0 || text[atPos] !== "@") return null;
	return { start: atPos, end: safeCursor, query };
}

export function mentionCandidates(
	query: string,
	members: Member[],
	currentUserId: string,
	allLabel: string,
): MentionTarget[] {
	const q = query.trim().toLowerCase();
	const out: MentionTarget[] = [];
	const allLower = allLabel.toLowerCase();
	if (!q || allLower.includes(q) || "all".includes(q) || "所有人".includes(q)) {
		out.push({ id: "all", displayName: allLabel, isAll: true });
	}
	for (const m of members) {
		if (m.principal_id === currentUserId) continue;
		const name = m.display_name?.trim();
		if (!name) continue;
		if (!q || name.toLowerCase().includes(q)) {
			out.push({
				id: m.principal_id,
				displayName: name,
				avatarUrl: m.avatar_url,
				principalType: m.principal_type,
			});
		}
	}
	return out;
}

export function insertMention(
	text: string,
	mention: ActiveMention,
	target: MentionTarget,
): { nextText: string; nextCursor: number } {
	const inserted = `@${target.displayName} `;
	const nextText = text.slice(0, mention.start) + inserted + text.slice(mention.end);
	return { nextText, nextCursor: mention.start + inserted.length };
}

export function deleteMentionBeforeCursor(
	text: string,
	cursor: number,
	members: Member[],
	allLabel: string,
): { nextText: string; nextCursor: number } | null {
	if (cursor <= 1 || cursor > text.length) return null;
	const before = text.slice(0, cursor);
	const names = new Set<string>([allLabel, ...ALL_TOKENS]);
	for (const m of members) {
		const n = m.display_name?.trim();
		if (n) names.add(n);
	}
	const sorted = Array.from(names).sort((a, b) => b.length - a.length);
	const lowerBefore = before.toLowerCase();
	for (const name of sorted) {
		const tokenWithSpace = `@${name.toLowerCase()} `;
		const tokenExact = `@${name.toLowerCase()}`;
		for (const tok of [tokenWithSpace, tokenExact]) {
			if (!lowerBefore.endsWith(tok)) continue;
			const start = before.length - tok.length;
			if (start === 0 || /\s/.test(before[start - 1])) {
				return {
					nextText: text.slice(0, start) + text.slice(cursor),
					nextCursor: start,
				};
			}
		}
	}
	return null;
}

export function resolveMentionIds(
	content: string,
	members: Member[],
	currentUserId: string,
): string[] {
	const chunks = content.toLowerCase().split(/(?:^|\s)@/u).slice(1);
	if (!chunks.length) return [];
	const ids: string[] = [];
	const isWordChar = /^[\p{L}\p{N}_]/u;

	if (
		chunks.some((c) =>
			ALL_TOKENS.some((tok) => c.startsWith(tok) && !isWordChar.test(c.slice(tok.length))),
		)
	) {
		ids.push("all");
	}
	for (const m of members) {
		if (m.principal_id === currentUserId) continue;
		const name = m.display_name?.trim().toLowerCase();
		if (!name) continue;
		if (chunks.some((c) => c.startsWith(name) && !isWordChar.test(c.slice(name.length)))) {
			ids.push(m.principal_id);
		}
	}
	return ids;
}

export interface TextSegment {
	text: string;
	mention?: boolean;
}

export function splitMentionSegments(
	content: string,
	members: Member[],
	allLabel: string,
): TextSegment[] {
	const names = new Set<string>([allLabel, ...ALL_TOKENS]);
	for (const m of members) {
		const n = m.display_name?.trim();
		if (n) names.add(n);
	}
	const sorted = Array.from(names).sort((a, b) => b.length - a.length);
	if (!sorted.length) return [{ text: content }];

	const segments: TextSegment[] = [];
	const lower = content.toLowerCase();
	const isWordChar = /^[\p{L}\p{N}_]/u;
	let i = 0;
	let plainStart = 0;

	while (i < content.length) {
		if (content[i] === "@" && (i === 0 || /\s/.test(content[i - 1]))) {
			const restLower = lower.slice(i + 1);
			const matched = sorted.find(
				(name) =>
					restLower.startsWith(name.toLowerCase()) &&
					!isWordChar.test(content.slice(i + 1 + name.length)),
			);
			if (matched) {
				if (i > plainStart) segments.push({ text: content.slice(plainStart, i) });
				const tokenEnd = i + 1 + matched.length;
				segments.push({ text: content.slice(i, tokenEnd), mention: true });
				i = tokenEnd;
				plainStart = i;
				continue;
			}
		}
		i++;
	}
	if (plainStart < content.length) {
		segments.push({ text: content.slice(plainStart) });
	}
	return segments.length ? segments : [{ text: content }];
}
