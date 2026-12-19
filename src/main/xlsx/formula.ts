/**
 * 公式安全闸（纯函数，不碰 IO）。
 *
 * 为什么要在写公式之前拦：xlsx 里的公式一旦被 Excel 打开就会执行。`WEBSERVICE` /
 * `RTD` / `DDE` / `CALL` 能把一个工作簿变成「打开就联网 / 调 DLL」的载体，而我们与用户
 * 都看不见它要连到哪里；`HYPERLINK` / `IMAGE` 也能把远程 URL 塞进文档。
 *
 * 判定：把双引号字符串换成空串（字符串里出现函数名不算调用），去掉空白与
 * `_xlfn.` / `_xlws.` 前缀（新函数在文件里就是这么存的），再在**整个公式**里找危险
 * 函数名——嵌套多深都一样。外部工作簿引用、URL、DDE 的 `|` 也算。
 *
 * 定义名（defined name）是常见的间接引用绕过：`=EVIL()` 单看只是普通调用，展开才是
 * `WEBSERVICE(...)`。调用方把工作簿里的定义名表传进来，这里按名字递归展开（最多
 * `MAX_DEFINED_NAME_DEPTH` 层）。**到上限还要继续展开就不追了，但回 `defined-name-depth`
 * 拒绝**；引用链上重复出现同一个名字（A→B→A）回 `defined-name-cycle`。两者都是保守拒绝：
 * 展开不完的链无法证明安全，就不能当成安全放行。
 *
 * **这不是沙箱**：运行时拼出来的引用（例如 `INDIRECT("[" & A1 & "]Sheet1!A1")`）静态
 * 看不出来；拦的是「明显的危险公式不进门」。
 */

export interface UnsafeFormula {
  /** 命中的函数名（大写）、`DDE`、`url` 或 `external-reference` */
  rule: string;
  /** 技术副行（英文，给日志 / agent 的错误正文；界面句子由 renderer 按 rule 拼） */
  detail: string;
}

/** 网络 / 外部执行函数。比较前公式已大写、去空白、剥 `_xlfn.` 前缀 */
const DANGEROUS_FUNCTIONS = new Set([
  "WEBSERVICE",
  "RTD",
  "CALL",
  "REGISTER",
  "REGISTER.ID",
  "DDE",
  "HYPERLINK",
  "IMAGE",
  "FILTERXML",
  "ENCODEURL",
]);

/** 定义名最多展开几层（A→B→C）；到了上限还要继续展开就不追了——但**不能放行**，见下 */
const MAX_DEFINED_NAME_DEPTH = 3;

/** 把双引号字符串换成空串：`="WEBSERVICE("` 不是调用，`=A1&"WEBSERVICE"` 也不是 */
function codeOf(formula: string): string {
  return formula.replace(/"(?:[^"]|"")*"/g, '""');
}

/** 统一形态：大写、去空白、剥掉 Excel 写新函数时加的 `_xlfn.` / `_xlws.` 前缀 */
function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/\s+/g, "").replace(/_XLFN\.|_XLWS\./g, "");
}

const FUNCTION_CALL = /(^|[^A-Z0-9_.$])([A-Z][A-Z0-9_.]*)\(/g;
const IDENTIFIER = /[A-Z_][A-Z0-9_.]*/g;
const EXTERNAL_REFERENCE = [
  /\[[^\]]*\.(?:XLSX|XLSM|XLSB|XLS|ODS|CSV)\]/,
  /\[\d+\]/,
  /\[[A-Z]:[\\/][^\]]*\]/,
  /\[[^\]]*\]!/,
  /\[[^\]]*\][A-Z0-9_.'"!]+!/,
];
const URL = /(?:HTTPS?|FTP|FTPS|FILE):\/\//;

/** 定义名表：名字（大写）→ 公式原文 */
export type DefinedNames = ReadonlyMap<string, string>;

/** 单个公式文本里有没有危险成分（不展开定义名） */
function directUnsafeOf(formula: string): UnsafeFormula | null {
  const code = normalizeCode(codeOf(formula));

  // DDE：`='Excel'|'Sheet'!R1C1` 这种竖线运算只属于 DDE（字符串已经剔掉了）
  if (code.includes("|")) {
    return { rule: "DDE", detail: "DDE-style formula (a | operator between strings) can talk to another application" };
  }

  // 危险函数先判（它比 URL / 外部引用更具体）：`=WEBSERVICE("https://x")` 该报 WEBSERVICE
  let match: RegExpExecArray | null;
  FUNCTION_CALL.lastIndex = 0;
  while ((match = FUNCTION_CALL.exec(code)) !== null) {
    const name = match[2] ?? "";
    if (DANGEROUS_FUNCTIONS.has(name)) {
      return {
        rule: name,
        detail: `${name} is a network / external-execution function and is not allowed in an edit`,
      };
    }
  }

  // URL 与外部引用**连字符串一起看**：`INDIRECT("[Book.xlsx]Sheet1!A1")` 一样会把外部
  // 工作簿拉进来。结构化引用 `Table[Amount]` 不会命中这几条模式。
  const text = formula.replace(/\s+/g, "").toUpperCase();
  const url = URL.exec(text);
  if (url !== null) {
    return { rule: "url", detail: `Formula contains a URL (${url[0]})` };
  }

  for (const pattern of EXTERNAL_REFERENCE) {
    if (pattern.test(text)) {
      return {
        rule: "external-reference",
        detail: "Formula links to an external workbook or resource",
      };
    }
  }
  return null;
}

/** 公式里提到的定义名（按标识符切分；只会命中调用方给的键） */
function definedNamesUsed(normalized: string, names: DefinedNames): string[] {
  const used: string[] = [];
  IDENTIFIER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IDENTIFIER.exec(normalized)) !== null) {
    const token = match[0];
    if (names.has(token)) used.push(token);
  }
  return used;
}

function unsafeWithNames(
  formula: string,
  names: DefinedNames | undefined,
  depth: number,
  stack: ReadonlySet<string>,
): UnsafeFormula | null {
  const direct = directUnsafeOf(formula);
  if (direct !== null) return direct;
  if (names === undefined) return null;
  const normalized = normalizeCode(codeOf(formula));
  const used = definedNamesUsed(normalized, names);
  if (used.length === 0) return null;

  // 循环（A→B→A）：同一名字在当前引用链上再次出现。保守拒绝，不静默放行。
  for (const name of used) {
    if (stack.has(name)) {
      return {
        rule: "defined-name-cycle",
        detail: `Defined name ${name} refers back to itself in the formula chain`,
      };
    }
  }
  // 深度上限到了但还要继续展开：这条链没法展开完，不能当成安全。
  if (depth >= MAX_DEFINED_NAME_DEPTH) {
    return {
      rule: "defined-name-depth",
      detail: `Formula reaches through more than ${MAX_DEFINED_NAME_DEPTH} defined names (next: ${used.join(", ")})`,
    };
  }
  for (const name of used) {
    const nestedStack = new Set(stack);
    nestedStack.add(name);
    const nested = unsafeWithNames(names.get(name) ?? "", names, depth + 1, nestedStack);
    if (nested !== null) {
      return {
        rule: nested.rule,
        detail: `${nested.detail} (reached through the defined name ${name})`,
      };
    }
  }
  return null;
}

/**
 * 公式危险吗？`formula` 带不带前导 `=` 都行。安全回 null。
 * `definedNames` 给了就一并展开（见文件顶注释的间接引用）。
 */
export function unsafeFormulaOf(formula: string, definedNames?: DefinedNames): UnsafeFormula | null {
  return unsafeWithNames(formula, definedNames, 0, new Set<string>());
}
