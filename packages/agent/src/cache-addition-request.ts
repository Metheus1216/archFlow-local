import {
  AgentCacheAddition,
  GraphNode,
  type AgentCheckpoint,
  type AgentResume,
} from "@arch-flow/shared";
import { isCurrentGraphRequest } from "./graph-reference.js";
import { parseKnowledgeRequest } from "./knowledge-request.js";

const ADD = "(?:新增|增加|添加|加上?)";
const COMMAND_PREFIX = "(?:请(?!问)(?:帮我)?|帮我|先|再|然后|接着|随后|最后|并且?|改图|改成|改为)";
const PREFIX = new RegExp(`^(?:(?:${COMMAND_PREFIX}|只|仅(?:仅)?)\\s*)+`, "u");
const BODY_SEPARATOR = /[，,。；;！!\r\n]+|\.(?=\s|$)|(?:然后|接着|随后|最后|再|并(?:且)?|顺便)(?=\s*(?:只|仅|请)?\s*(?:解释|解读|说明|讲讲|说说|改图|新增|增加|添加|加|连|删除|移除|替换|修改|把|将|生成|画))/gu;
const QUOTED = /```[\s\S]*?```|「[^」\r\n]*」|『[^』\r\n]*』|“[^”\r\n]*”|‘[^’\r\n]*’|"[^"\r\n]*"|`[^`\r\n]*`/gu;
const INTENT_SEPARATOR = /[，,。；;！!\r\n]+|(?:然后|接着|随后|最后|(?<!不|不要|不用|不必|勿|别)再)\s*/gu;
const ACTION_LOCATION = "(?:(?:在|给|为|对)[^，,。；;？?\\r\\n]{1,120}?)?";
const NODE_PREFIX = `${ACTION_LOCATION}${ADD}\\s*(?:(?:一个|1\\s*个)\\s*)?`;
const NAMED_CACHE = new RegExp(`^${NODE_PREFIX}(?:名为|叫(?:作)?|名称为)\\s*(?<label>.+?)\\s*的?\\s*缓存(?:节点)?$`, "du");
const CACHE_BY_LABEL = new RegExp(`^${NODE_PREFIX}缓存节点\\s*(?:名为|叫(?:作)?|[:：])?\\s*(?<label>.+)$`, "du");
const QUOTED_CACHE_LABEL = new RegExp(`^${NODE_PREFIX}(?<label>\\uFFFC+)\\s*缓存(?:节点)?$`, "du");
const REDIS_NODE = new RegExp(`^${NODE_PREFIX}(?<label>Redis)(?:\\s*(?:缓存(?:节点)?|节点))?$`, "diu");
const UNNAMED_CACHE = new RegExp(`^${NODE_PREFIX}缓存(?:节点)?$`, "u");
const DIRECTIONAL_LINK = new RegExp(`^(?:${ADD}|连(?:接)?)?\\s*(?:一条\\s*)?(?:从|把|将)?\\s*(?<source>.+?)\\s*(?:连(?:接)?到|到|指向|→|->)\\s*(?<target>.+?)\\s*(?:的?\\s*(?:连线|连接|线|边))?$`, "du");
const LINK_LANGUAGE = /(?:连线|连接|的线|的边)$|连(?:接)?到|指向|→|->|^从.+到/u;
const JOINED_LINK = /(?:以及|和|并(?:且)?|同时)(?=\s*.+(?:连线|连接|的线|的边)$)/gu;
const PRESERVE = /^(?:(?:原有|原来|原图|已有|其他|其余|剩下)(?:的|其他)?(?:节点和连线|节点与连线|节点|连线|链路|部分|内容|所有|全部)?(?:都|全部)?(?:保持原样|保持不变|不变|不动|保留|原样保留|不要改)|(?:保留|保持)(?:原图|其余|其他)(?:的)?(?:节点和连线|部分|内容)?(?:不变|原样)?)$/u;
const EXPLAIN = /^(?:解释|解读|说明|讲讲|说说)/u;
const ORIGINAL_EXPLANATION_NOTE = /^(?:解释|解读|说明)(?:原图|原架构图|修改前的图)时/u;
const EXPLANATION_OMISSION = /^(?:不(?:用|要|必)?提(?:到)?|不涉及)\s*[^，。；]+$/u;
const GENERATE = /^(?:(?:为|给).+?)?(?:生成|创建|绘制|画).*(?:架构图|系统图|画布|初稿|一张图)/u;
const GENERATION_LINKS = /^(?:按(?:这个|上述|指定的)?顺序|依次)(?:连接|连线)$/u;
const COURTESY = /^(?:你好|您好|谢谢|多谢)$/u;
const LIMITED_COMMAND = new RegExp(`^(?:${COMMAND_PREFIX}\\s*)*(?:只|仅)`, "u");
const EXPLICIT_NODE = /节点|名为|叫(?:作)?|名称为|\uFFFC/u;
const AMBIGUOUS_LINK = /(?:连起来|双向|互连)/u;
const NON_EXECUTION = /^(?:如果|假如|假设|举例|例如|比如|请问|讨论|评价|评估|翻译|引用|(?:我)?想(?:知道|问))/u;
const DISCUSSION_TAIL = /^(?:这样|这么做|这个方案)?\s*(?:好吗|可以吗|行吗|合适吗|合理吗|可行吗|怎么样|会有什么影响)[？?]?$/u;
const CACHE_ACTION = /(?:新增|增加|添加|接入|加上?)[^，,。；;？?\r\n]{0,160}?(?:缓存|\bRedis\b)/iu;
const CACHE_COMMAND = new RegExp(`^(?<location>${ACTION_LOCATION})${CACHE_ACTION.source}`, "iu");
const DECLINED_CACHE_ACTION = new RegExp(
  `^${ACTION_LOCATION}(?:不需要|无需|不必|不要|不用|不再|暂不|请勿|勿|别|不)\\s*(?:再\\s*)?${ACTION_LOCATION}${CACHE_ACTION.source}`,
  "iu",
);
const SOURCE_ID = /^(?:节点\s*)?(?:id|编号)(?:\s*[:：]\s*|\s+)/iu;
const CANCEL = /^(?:取消(?:(?:这次|本轮))?(?:改图|修改|新增缓存)?|算了|停止(?:改图)?|(?:先)?(?:不需要|无需|不要|不必|不用|不再|暂不|别)(?:再)?(?:改图|修改(?:(?:当前)?(?:图|画布|草稿))?|加(?:缓存)?)(?:了)?)[。.!！]*$/u;

export const CACHE_ADDITION_QUESTION =
  "请确认新缓存的名称和连线起点，例如「新增名为 Redis 的缓存节点，只加一条从库存服务到 Redis 的连线」。";

const maskQuotes = (text: string) => text.replace(QUOTED, (token) => "\uFFFC".repeat(token.length));

const splitAt = (input: string, delimiter: RegExp) => {
  const parts: string[] = [];
  let start = 0;
  for (const { index, 0: separator } of maskQuotes(input).matchAll(delimiter)) {
    parts.push(input.slice(start, index));
    start = index + separator.length;
  }
  return [...parts, input.slice(start)].map((part) => part.trim()).filter(Boolean);
};

const readNonWriteIntent = (input: string) => {
  const commands = splitAt(input, INTENT_SEPARATOR)
    .map((clause) => maskQuotes(clause.replace(PREFIX, "")));
  if (commands.some((command) => DECLINED_CACHE_ACTION.test(command))) return "declined";
  if ((CACHE_ACTION.test(input) && commands.some((command) => NON_EXECUTION.test(command))) ||
    commands.some((command) => /[?？]/u.test(command) && CACHE_ACTION.test(command)) ||
    (commands.some((command) => CACHE_COMMAND.test(command)) &&
      commands.some((command) => DISCUSSION_TAIL.test(command))))
    return "discussion";
  return undefined;
};

export const isCacheAdditionDiscussion = (input: string) => {
  const intent = readNonWriteIntent(input);
  if (intent) return intent;
  const source = parseKnowledgeRequest(input);
  return source?.directed ? readNonWriteIntent(source.instruction) : undefined;
};

export const readCacheCancellationExplanation = (input: string) =>
  splitAt(input, BODY_SEPARATOR)
    .filter((clause) => EXPLAIN.test(clause.replace(PREFIX, "")) && isCurrentGraphRequest(clause))
    .join("，") || undefined;

const readLabel = (value: string) => {
  const text = value.trim();
  const quoted = text.match(QUOTED);
  const literal = quoted?.[0] === text && !text.startsWith("```") ? text.slice(1, -1) : text;
  if (literal === text && /[「」『』“”‘’"`]|(?:或者|任选|其中一个)|[?？]/u.test(text)) return undefined;
  return GraphNode.shape.label.safeParse(literal).data;
};

const readSource = (value: string) => {
  const text = value.trim();
  const idPrefix = SOURCE_ID.exec(text);
  const selector = text.slice(idPrefix?.[0].length ?? 0);
  const source = readLabel(selector);
  if (!source) return undefined;
  const sourceById = idPrefix ? true : selector.match(QUOTED) ? false : undefined;
  return { source, sourceById };
};

const readCache = (clause: string) => {
  const masked = maskQuotes(clause);
  const match = NAMED_CACHE.exec(masked) ?? CACHE_BY_LABEL.exec(masked) ??
    QUOTED_CACHE_LABEL.exec(masked) ?? REDIS_NODE.exec(masked);
  const name = match?.indices?.groups?.label;
  if (name) return { label: readLabel(clause.slice(...name)) };
  return UNNAMED_CACHE.test(masked) || (CACHE_COMMAND.test(masked) && !LINK_LANGUAGE.test(masked))
    ? { label: undefined }
    : undefined;
};

const readLink = (clause: string, label: string) => {
  const masked = maskQuotes(clause);
  if (!LINK_LANGUAGE.test(masked)) return undefined;
  const groups = DIRECTIONAL_LINK.exec(masked)?.indices?.groups;
  if (!groups?.source || !groups.target) return undefined;
  const target = readLabel(clause.slice(...groups.target));
  if (target !== label && target !== "它" && target !== "新缓存" && target !== "新缓存节点") return undefined;
  const source = readSource(clause.slice(...groups.source));
  return AgentCacheAddition.safeParse({ label, ...source }).data;
};

type ExplanationInstructions = NonNullable<NonNullable<AgentCheckpoint["cacheAddition"]>["explanationInstructions"]>;

const parseCacheAddition = (input: string) => {
  const source = parseKnowledgeRequest(input);
  const directedSource = source?.directed ? source : undefined;
  const scopedInput = directedSource?.instruction ?? input;
  if (readNonWriteIntent(input) || (directedSource && readNonWriteIntent(scopedInput))) return undefined;
  const clauses = splitAt(scopedInput, BODY_SEPARATOR).flatMap((clause) => splitAt(clause, JOINED_LINK));
  const commands = clauses.map((clause) => clause.replace(PREFIX, "").trim());
  if (commands.some((clause) =>
    (NON_EXECUTION.test(maskQuotes(clause)) || /[?？]/u.test(maskQuotes(clause))) && CACHE_ACTION.test(clause)))
    return undefined;
  const additions = commands.flatMap((clause, index) => {
    const cache = readCache(clause);
    return cache ? [{ ...cache, index }] : [];
  });
  const [addition] = additions;
  if (!addition) return undefined;

  const link = addition.label && readLink(commands[addition.index + 1] ?? "", addition.label);
  const limited = clauses.some((clause, index) => {
    if (EXPLAIN.test(commands[index] ?? "")) return false;
    const masked = maskQuotes(clause);
    return (LIMITED_COMMAND.test(masked) && (index !== addition.index || EXPLICIT_NODE.test(masked))) ||
      PRESERVE.test(masked) || AMBIGUOUS_LINK.test(masked) ||
      (index !== addition.index && LINK_LANGUAGE.test(masked));
  });
  if (!link && !limited) return undefined;

  const generation = commands.findIndex((clause) => GENERATE.test(clause));
  const generatesFirst = generation >= 0 && generation < addition.index;
  const generationInstruction = generatesFirst
    ? commands.slice(generation, addition.index)
      .filter((clause, index) => index === 0 || GENERATION_LINKS.test(clause)).join("，")
    : undefined;
  const explanations: ExplanationInstructions = { before: [], between: [], after: [] };
  const explanationClauses = new Set<number>();
  for (const [index, clause] of clauses.entries()) {
    const command = commands[index] ?? "";
    if (!EXPLAIN.test(command)) continue;
    const isOriginalNote = ORIGINAL_EXPLANATION_NOTE.test(command);
    const phase = isOriginalNote || index < addition.index
      ? generatesFirst && index > generation && !isOriginalNote ? "between" : "before"
      : "after";
    const next = clauses[index + 1];
    const omission = isOriginalNote && next && EXPLANATION_OMISSION.test(next) ? next : undefined;
    explanationClauses.add(index);
    if (omission) explanationClauses.add(index + 1);
    explanations[phase].push(omission ? `${clause}，${omission}` : clause);
  }
  const unknown = commands.some((clause, index) =>
    index !== addition.index && index !== addition.index + 1 &&
    (index !== generation || !generatesFirst) &&
    !(generatesFirst && index < addition.index && GENERATION_LINKS.test(clause)) &&
    clause.length > 0 && !explanationClauses.has(index) && !PRESERVE.test(clause) && !COURTESY.test(clause));
  const request = additions.length === 1 && !unknown ? link || undefined : undefined;
  const location = CACHE_COMMAND.exec(maskQuotes(commands[addition.index] ?? ""))?.groups?.location;
  return {
    request,
    evidenceInput: directedSource ? input : undefined,
    generationInstruction,
    explanationInstructions: explanationClauses.size ? explanations : undefined,
    targetsCurrentGraph: Boolean(location && isCurrentGraphRequest(location)),
  };
};

export const readCacheAddition = (input: string, resume?: AgentResume) => {
  const original = parseCacheAddition(input);
  const replacement = resume && parseCacheAddition(resume.answer);
  const pending = resume?.checkpoint.cacheAddition;
  const scoped = original ?? replacement;
  if (!pending || !resume) return scoped && {
    ...scoped,
    generatesFirst: scoped.generationInstruction !== undefined,
    explains: Boolean(scoped.explanationInstructions),
    canceled: false,
  };

  let request = pending.request;
  let evidenceInput = pending.evidenceInput;
  const answerIntent = isCacheAdditionDiscussion(resume.answer);
  const canceled = answerIntent === "declined" || splitAt(resume.answer, INTENT_SEPARATOR)
    .some((clause) => CANCEL.test(clause.replace(PREFIX, "")) ||
      (LIMITED_COMMAND.test(clause) && EXPLAIN.test(clause.replace(PREFIX, "")) && !replacement));
  if (canceled || answerIntent === "discussion") {
    request = undefined;
  } else if (replacement) {
    request = replacement.request;
    evidenceInput = replacement.evidenceInput ?? evidenceInput;
  } else if (pending.answerKind === "source" && pending.request) {
    const source = readSource(resume.answer);
    request = source && { label: pending.request.label, ...source };
  } else if (pending.answerKind) {
    request = undefined;
  }
  const switchesToCurrent = replacement?.targetsCurrentGraph && !replacement.generationInstruction;
  const generationInstruction = replacement?.generationInstruction ??
    (switchesToCurrent ? undefined : pending.generationInstruction);
  const explanationInstructions = replacement?.explanationInstructions ??
    (switchesToCurrent ? undefined : pending.explanationInstructions);
  return {
    request,
    evidenceInput,
    generationInstruction,
    generatesFirst: generationInstruction !== undefined,
    explanationInstructions,
    explains: Boolean(explanationInstructions && Object.values(explanationInstructions).some((clauses) => clauses.length)),
    canceled,
  };
};
