const CANVAS = "(?:当前)?(?:画布|草稿)";
const SAVE = "(?:保存|写入|提交|应用|更新)";
const STATE = "(?:尚未|暂未|仍未|还未|并未|没有|未能|未|无法|不能|已经|已|成功)(?:直接|实际)?";
const ENGLISH_CANVAS = "(?:the |this )?(?:current )?(?:canvas|draft)";
const ENGLISH_SAVE = "(?:saved|committed|applied|written|updated)";
const SAVE_STATUS = `(?:${[
  `${STATE}${SAVE}(?:到|至)?${CANVAS}`,
  `${STATE}(?:在|向|到)${CANVAS}(?:上|中)?${SAVE}`,
  `${CANVAS}${STATE}${SAVE}`,
  `未(?:表示|宣称)${CANVAS}已(?:经)?${SAVE}`,
  `${ENGLISH_CANVAS} (?:has(?: not|n't)?(?: yet)? been|is(?: not|n't)?) (?:yet )?${ENGLISH_SAVE}(?: yet)?`,
  `(?:not (?:yet )?|already )?${ENGLISH_SAVE} (?:to|in) ${ENGLISH_CANVAS}(?: yet)?`,
].join("|")})(?:[ \t]*[（(]草稿第[ \t]*\\d+[ \t]*版[）)])?`;

const PARENTHETICAL_STATUS = new RegExp(`[（(][ \t]*${SAVE_STATUS}[ \t]*[）)]`, "giu");
const TRAILING_STATUS = new RegExp(`[,，;；][ \t]*${SAVE_STATUS}[ \t]*(?=[。.!?！？）)\r\n]|$)`, "giu");
const STANDALONE_STATUS = new RegExp(`(?<=^|[。.!?！？\r\n])[ \t]*(?:[-*][ \t]+)?${SAVE_STATUS}[ \t]*(?:[。.!?！？][ \t]*|(?=[\r\n]|$))`, "giu");

export const omitCanvasSaveStatus = (text: string): string =>
  text.replace(PARENTHETICAL_STATUS, "")
    .replace(TRAILING_STATUS, "")
    .replace(STANDALONE_STATUS, "")
    .trim();

export const formatSavedCanvasReply = (text: string, draftVersion: number): string =>
  [omitCanvasSaveStatus(text), `已保存到画布（草稿第 ${draftVersion} 版）。`]
    .filter(Boolean)
    .join("\n\n");
