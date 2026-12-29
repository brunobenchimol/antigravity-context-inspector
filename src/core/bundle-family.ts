import type { SessionSummary } from "../storage/driver.ts";

export const DEFAULT_SLUG_MAX_LEN = 40;

export interface ResolvedBundleFamily {
  requestedSessionId: string;
  rootSessionId: string;
  climbedToParent: boolean;
  rootSummary: SessionSummary;
  descendantSummaries: SessionSummary[];
  depthById: Map<string, number>;
  parentById: Map<string, string | null>;
}

/** Deterministic base name without timestamp: `agy-ctx-bundle-<rootShortId>`. */
export function buildBundleBaseName(rootSessionId: string): string {
  return `agy-ctx-bundle-${rootSessionId.slice(0, 8)}`;
}

/**
 * Generates a lowercase ASCII hyphenated slug up to `maxLen` chars.
 * When truncated, preserves head and tail hyphen-delimited tokens so
 * discriminating suffixes like `tempo-1`, `fatia-01`, `phase-3` stay intact.
 */
export function slugifyBundleSegment(raw: string, maxLen = DEFAULT_SLUG_MAX_LEN): string {
  const normalized = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!normalized) return "subagent";
  if (normalized.length <= maxLen) return normalized;

  const tokens = normalized.split("-").filter(Boolean);
  if (tokens.length >= 2) {
    const tailParts: string[] = [];
    let tailLen = 0;
    for (let i = tokens.length - 1; i >= 1; i--) {
      const tok = tokens[i]!;
      const nextLen = tailLen === 0 ? tok.length : tailLen + 1 + tok.length;
      if (tailParts.length === 0 || nextLen <= Math.floor(maxLen * 0.45)) {
        tailParts.unshift(tok);
        tailLen = nextLen;
      } else {
        break;
      }
      if (tailParts.length >= 2 && tailLen >= 8) break;
    }
    const tail = tailParts.join("-");
    if (tail.length < maxLen - 2) {
      const budgetHead = maxLen - tail.length - 1;
      const headParts: string[] = [];
      let headLen = 0;
      for (let i = 0; i < tokens.length - tailParts.length; i++) {
        const tok = tokens[i]!;
        const nextLen = headLen === 0 ? tok.length : headLen + 1 + tok.length;
        if (nextLen <= budgetHead) {
          headParts.push(tok);
          headLen = nextLen;
        } else {
          break;
        }
      }
      const head = headParts.length > 0 ? headParts.join("-") : tokens[0]!.slice(0, budgetHead);
      const combined = `${head}-${tail}`.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
      if (combined.length > 0 && combined.length <= maxLen) return combined;
    }
  }

  const headLen = Math.max(1, Math.floor((maxLen - 1) * 0.55));
  const tailLen = Math.max(1, maxLen - 1 - headLen);
  return `${normalized.slice(0, headLen).replace(/-+$/g, "")}-${normalized.slice(-tailLen).replace(/^-+/g, "")}`.slice(
    0,
    maxLen,
  );
}

/**
 * Resolves ancestor auto-climb and recursive descendants for a requested session.
 * Protected against cycles in both parent chains and descendant edges.
 */
export function resolveBundleFamily(
  allSummaries: readonly SessionSummary[],
  childrenByParent: ReadonlyMap<string, readonly string[]>,
  requestedSummary: SessionSummary,
  options?: { noClimb?: boolean },
): ResolvedBundleFamily {
  const byId = new Map<string, SessionSummary>();
  const parentLookup = new Map<string, string>();
  const childrenLookup = new Map<string, Set<string>>();

  const addEdge = (parentId: string, childId: string): void => {
    if (!parentId || !childId || parentId === childId) return;
    if (!parentLookup.has(childId)) parentLookup.set(childId, parentId);
    const set = childrenLookup.get(parentId) ?? new Set<string>();
    set.add(childId);
    childrenLookup.set(parentId, set);
  };

  for (const s of allSummaries) {
    byId.set(s.conversationId, s);
    if (s.parentConversationId) addEdge(s.parentConversationId, s.conversationId);
  }
  if (!byId.has(requestedSummary.conversationId)) {
    byId.set(requestedSummary.conversationId, requestedSummary);
    if (requestedSummary.parentConversationId) {
      addEdge(requestedSummary.parentConversationId, requestedSummary.conversationId);
    }
  }
  for (const [pId, children] of childrenByParent.entries()) {
    for (const cId of children) addEdge(pId, cId);
  }

  const requestedSessionId = requestedSummary.conversationId;
  let rootSessionId = requestedSessionId;
  let climbedToParent = false;

  if (!options?.noClimb) {
    const seenAncestors = new Set<string>([rootSessionId]);
    while (true) {
      const candidateParent = parentLookup.get(rootSessionId);
      if (!candidateParent || seenAncestors.has(candidateParent) || !byId.has(candidateParent)) {
        break;
      }
      seenAncestors.add(candidateParent);
      rootSessionId = candidateParent;
      climbedToParent = true;
    }
  }

  const rootSummary = byId.get(rootSessionId) ?? requestedSummary;
  const depthById = new Map<string, number>([[rootSessionId, 0]]);
  const parentById = new Map<string, string | null>([[rootSessionId, null]]);
  const descendantSummaries: SessionSummary[] = [];

  const queue: string[] = [rootSessionId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentDepth = depthById.get(currentId) ?? 0;
    const childIds = childrenLookup.get(currentId);
    if (!childIds) continue;
    for (const childId of childIds) {
      if (depthById.has(childId)) continue;
      depthById.set(childId, currentDepth + 1);
      parentById.set(childId, currentId);
      const childSummary = byId.get(childId);
      if (childSummary) descendantSummaries.push(childSummary);
      queue.push(childId);
    }
  }

  return {
    requestedSessionId,
    rootSessionId,
    climbedToParent,
    rootSummary,
    descendantSummaries,
    depthById,
    parentById,
  };
}
