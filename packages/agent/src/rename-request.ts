import type { AgentRenameRequest } from "@arch-flow/shared";

const QUOTED_NAME = /「[^」\r\n]*」|『[^』\r\n]*』|“[^”\r\n]*”|"[^"\r\n]*"|`[^`\r\n]*`/gu;
const QUOTED_PLACEHOLDER = "\uFFFC";
const COMMAND_PREFIX = String.raw`(?:只|仅|请(?:帮我)?|麻烦(?:帮我)?|帮我|先|首先|再|然后|接着|随后|最后|并且?|且|同时|另外|顺便|顺手|顺带|按刚才说的|(?:please|only|just)\b)\s*`;
const EDIT_VERB = String.raw`(?:改名|更名|重命名|改图|改(?:类型|描述|连线|成|为)|修改|调整|更新|添加|增加|新增|接入|加|删掉|删除|移除|去掉|替换|重画|重新设计|连上|断开|(?:rename|edit|add|remove|delete|replace)\b)`;
const CREATE_VERB = "(?:(?:重新)?(?:生成|创建|新建|绘制|画)|(?:generate|create|draw)\\b)";
const ANOTHER_COMMAND = `(?:把|将|给|为|${EDIT_VERB}|${CREATE_VERB}|解释|说明|讲解|讲讲|回答|(?:explain|describe)\\b)`;
const CLAUSE_BREAK = new RegExp(
  String.raw`[，,。；;！!\r\n]+|\.(?=\s|$)|(?:然后|接着|随后|最后|再|并且?|且|同时|顺便|顺手|顺带|\b(?:and|then)\s+)(?=\s*(?:${COMMAND_PREFIX}){0,4}${ANOTHER_COMMAND})`,
  "giu",
);
const LEADING_COMMAND_PREFIX = new RegExp(`^(?:${COMMAND_PREFIX})+`, "iu");
const OTHER_EDIT = new RegExp(`^(?:(?:把|将)|(?:(?:给|为|在).+?)?${EDIT_VERB})`, "iu");
const RECOGNIZED_GENERATION = new RegExp(`^(?:为.+?)?${CREATE_VERB}`, "iu");
const GRAPH_OBJECT = /架构图|系统图|画布|草稿|初稿|一[张幅]图|\b(?:diagram|canvas)\b/iu;
const NON_COMMAND = /^(?:如果|假如|假设|若是|例如|比如|举例|示例|示范|翻译|引用|(?:我)?想(?:知道|问)|(?:评价|评估)(?:一下)?$|(?:解释|说明|讲讲|说说)(?:下面|以下|这条|这个)(?:的)?(?:句子|话|示例|例子|指令|命令)|(?:if|suppose|example|translate)\b)/iu;
const CANCELED_EDIT = /^(?:(?:(?:我|我们)\s*)?(?:(?:还是|现在|暂时)\s*)?(?:算了|取消|撤销|停止|暂不|不必|不要|不用|别|无需|不想|不)\s*(?:再)?\s*(?:(?:把|将|给).+?)?(?:改|修改|更名|重命名|继续|变更|保存|执行|提交|了|$)|(?:no|cancel|stop)\s*$|(?:do not|don't|never)\s+(?:rename|edit|save)\b)/iu;
const CONFIRM_FIRST = /^(?:等我确认|让我确认|问我确认|我确认后|确认后|预览(?:一下)?$)/u;
const NEGATED_TARGET = /(?:不要|别|无需|不用|不必|不再|暂不|禁止|不)(?:再)?\s*$/u;
const EXPLICIT_ALTERNATIVE = /(?:\S\s*)或(?=\s*\S)|或者|还是|任选|随便(?:取|叫|一个)?|\bor\b/iu;
const UNRESOLVED_LABEL = /^(?:(?:一个)?(?:更合适|合适|更好)的新?(?:名字|名称|标签)|(?:你|文档|资料|规范)[^。]{0,20}(?:推荐|建议|指定|给出|要求)的新?(?:名字|名称|标签))$/u;
const ACKNOWLEDGEMENT = /^(?:好[的吧]?|是[的]?|确认|确定|同意|可以|没问题|ok|yes)[。.！!]*$/iu;
const QUESTION_END = /(?:会(?:怎样|怎么样|如何)|有什么(?:问题|影响|风险)|是否可行|行不行|可不可以|吗|么)\s*$/u;
const ANOTHER_RENAME = /(?:还|也|另)(?:要)?(?:改名|重命名)(?:为|成|到)/u;
const RENAME_WORDING = /(?:改|换)(?:一个|个|一下)?名|更名|重命名|(?:名称|名字|标签)\s*(?:从[^\r\n]*?)?(?:改为|改成|改一下|换成|改变|修改|更新)|\brenam(?:e|ed|ing)\b/iu;
const RENAME_RESTRICTION = /(?:不要|不必|不用|不需要|不允许|无需|别|暂不|禁止|不)(?:再|先)?\s*(?:改名|更名|重命名)|(?:名称|名字|标签)(?:都)?(?:保持不变|不变|保留|不要改)|(?:do not|don't|never)\s+rename\b/iu;
const EXPLANATION_ACTION = /^(?:用[^\r\n]{1,24}?)?(?:(?:解释|说明|讲解)(?!时|的时候)|讲讲|说说|(?:explain|describe)\b)/iu;
const KEEP_REST = /^(?:(?:其他|其余|原有)(?:的)?(?:所有|全部)?(?:节点和连线|节点与连线|节点|连线|边|部分|名字|名称|描述)?(?:都|全部)?(?:不动|不变|保持原样|保持不变|原样保留|保留|不要改)|(?:不要|别|无需)(?:修改|改动|改)(?:其他|其余)(?:的)?(?:属性|节点|连线|字段|内容|部分|东西)?)$/u;
const COURTESY = /^(?:谢谢|感谢|多谢|thanks|thank you)$/iu;
const CURRENT_GRAPH = /^(?:当前(?:的)?|这[张幅]|本轮(?:的)?)?(?:架构图|系统图|画布|草稿|图)(?:中|里|上)的?\s*/u;
const NODE_ID = /^(?:(?:(?:节点\s*|node\s+)?id|节点\s*编号)(?:\s*[:：]\s*|\s+)|(?:节点|node)\s+)/iu;

const RENAME = /^(?:(?:把|将)\s*(?<target>.+?)\s*)?(?:改名|更名|重命名)(?:\s*(?:为|成|叫(?:作)?|到|[:：])\s*(?<newLabel>.*))?$/du;
const RENAME_FIELD = /^(?:把|将)\s*(?<target>.+?)\s*的(?:显示)?(?:名字|名称|标签)\s*(?:从\s*(?<expectedLabel>.+?)\s*)?(?:改|换|更新)(?:为|成)\s*(?<newLabel>.*)$/du;
const RENAME_EN = /^rename\s+(?<target>.+?)(?:\s+to\s+(?<newLabel>.+))?$/diu;

const maskQuotedNames = (value: string) =>
  value.replace(QUOTED_NAME, (match) => QUOTED_PLACEHOLDER.repeat(match.length));

const maskQuotedText = (input: string) =>
  maskQuotedNames(input.replace(/```[\s\S]*?```/gu, (block) => QUOTED_PLACEHOLDER.repeat(block.length)));

const splitCommands = (input: string, masked: string) => {
  const clauses: string[] = [];
  let start = 0;
  for (const { index, 0: separator } of masked.matchAll(CLAUSE_BREAK)) {
    clauses.push(input.slice(start, index));
    start = index + separator.length;
  }
  clauses.push(input.slice(start));
  return clauses.map((clause) => clause.trim()).filter(Boolean);
};

const stripCommandPrefix = (clause: string) => clause.replace(LEADING_COMMAND_PREFIX, "").trim();

export const cancelsRename = (input: string): boolean => {
  const masked = maskQuotedText(input);
  return splitCommands(masked, masked)
    .map(stripCommandPrefix)
    .some((clause) => !KEEP_REST.test(clause) && CANCELED_EDIT.test(clause));
};

export const needsRenameConfirmation = (input: string): boolean => {
  const masked = maskQuotedText(input);
  const clauses = splitCommands(masked, masked).map(stripCommandPrefix);
  const renameClauses = clauses.filter((clause) => RENAME_WORDING.test(clause));
  if (!renameClauses.length) return false;
  if (renameClauses.some((clause) => !RENAME_RESTRICTION.test(clause))) return true;
  return !clauses.some((clause) => !RENAME_WORDING.test(clause) && OTHER_EDIT.test(clause));
};

const readName = (value: string | undefined): string | undefined => {
  const name = value?.trim();
  if (!name) return undefined;
  const quoted = name.match(QUOTED_NAME);
  if (!quoted) return /[「」『』“”"`]/u.test(name) ? undefined : name;
  return quoted[0] === name ? name.slice(1, -1).trim() || undefined : undefined;
};

const readTarget = (input: string | undefined): Pick<AgentRenameRequest, "target" | "byId"> => {
  const selector = input?.trim().replace(CURRENT_GRAPH, "");
  if (!selector) return {};
  const idPrefix = NODE_ID.exec(selector);
  const target = readName(idPrefix ? selector.slice(idPrefix[0].length) : selector);
  if (!target) return {};
  if (idPrefix) return { target, byId: true };
  return selector.match(QUOTED_NAME) ? { target, byId: false } : { target };
};

const isLiteralReply = (input: string) => {
  const masked = maskQuotedNames(input.trim());
  return (
    !/[，,。；;？！?!\r\n]/u.test(masked) &&
    !cancelsRename(masked) &&
    !KEEP_REST.test(masked) &&
    !NON_COMMAND.test(masked) &&
    !ACKNOWLEDGEMENT.test(masked) &&
    !OTHER_EDIT.test(masked) &&
    !EXPLICIT_ALTERNATIVE.test(masked) &&
    !QUESTION_END.test(masked)
  );
};

export const parseRenameTarget = (input: string): Pick<AgentRenameRequest, "target" | "byId"> =>
  isLiteralReply(input) ? readTarget(input) : {};

export const parseRenameLabel = (input: string): string | undefined =>
  isLiteralReply(input) && !UNRESOLVED_LABEL.test(input.trim()) ? readName(input) : undefined;

const readRename = (clause: string, masked: string): AgentRenameRequest | null => {
  const match = RENAME.exec(masked) ?? RENAME_FIELD.exec(masked) ?? RENAME_EN.exec(masked);
  const groups = match?.indices?.groups;
  if (!groups) return null;
  const { target, newLabel, expectedLabel } = groups;
  if (target && NEGATED_TARGET.test(masked.slice(...target))) return null;
  const maskedLabel = newLabel ? masked.slice(...newLabel) : "";

  const request = readTarget(target && clause.slice(...target));
  const bareLabel = newLabel && clause.slice(...newLabel);
  const label = EXPLICIT_ALTERNATIVE.test(maskedLabel) || UNRESOLVED_LABEL.test(maskedLabel.trim()) || /(?:^|[^\uFFFC\s])\s*吧\s*$/u.test(maskedLabel)
    ? undefined
    : readName(bareLabel?.replace(/([」』”"`])\s*吧\s*$/u, "$1"));
  const previousLabel = readName(expectedLabel && clause.slice(...expectedLabel));
  if (expectedLabel && previousLabel === undefined) return {};
  return {
    ...request,
    ...(label !== undefined ? { newLabel: label } : {}),
    ...(previousLabel !== undefined ? { expectedLabel: previousLabel } : {}),
  };
};

type ExplanationInstructions = { before: string[]; between: string[]; after: string[] };

export const parseRenameRequest = (input: string): {
  request: AgentRenameRequest;
  standalone: boolean;
  allowsGenerationBefore: boolean;
  explanationOrder?: { beforeFirstWrite: boolean; afterLastWrite: boolean };
  explanationInstructions?: ExplanationInstructions;
} | null => {
  const masked = maskQuotedText(input);
  if (/[?？]/u.test(masked)) return null;

  let rename: AgentRenameRequest | null = null;
  let otherClauses = 0;
  let generationCount = 0;
  let incompatibleEdit = false;
  const explanationInstructions: ExplanationInstructions = { before: [], between: [], after: [] };
  for (const clause of splitCommands(input, masked)) {
    const command = stripCommandPrefix(clause);
    if (!command || KEEP_REST.test(command) || COURTESY.test(command)) continue;
    const maskedCommand = maskQuotedNames(command);
    if (
      NON_COMMAND.test(command) || CANCELED_EDIT.test(command) ||
      QUESTION_END.test(maskedCommand) || CONFIRM_FIRST.test(command)
    ) return null;

    if (rename && /^(?:或者|还是|or\b)/iu.test(command)) {
      delete rename.newLabel;
      continue;
    }

    const request = readRename(command, maskedCommand);
    if (request) {
      if (rename) incompatibleEdit = true;
      rename = request;
      continue;
    }

    otherClauses += 1;
    if (EXPLANATION_ACTION.test(maskedCommand)) {
      if (rename) explanationInstructions.after.push(clause);
      else if (generationCount > 0) explanationInstructions.between.push(clause);
      else explanationInstructions.before.push(clause);
    } else if (RECOGNIZED_GENERATION.test(command)) {
      generationCount += 1;
      if (rename || generationCount > 1 || !GRAPH_OBJECT.test(command)) incompatibleEdit = true;
    } else if (OTHER_EDIT.test(command) || ANOTHER_RENAME.test(maskedCommand)) incompatibleEdit = true;
  }

  if (!rename) return null;
  if (incompatibleEdit) return { request: {}, standalone: false, allowsGenerationBefore: false };
  const { before, between, after } = explanationInstructions;
  return {
    request: rename,
    standalone: otherClauses === 0,
    allowsGenerationBefore: generationCount === 1,
    ...(before.length || between.length || after.length ? {
      explanationOrder: { beforeFirstWrite: before.length > 0, afterLastWrite: after.length > 0 },
      explanationInstructions,
    } : {}),
  };
};
