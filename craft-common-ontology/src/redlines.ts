import { CONCEPT_MAX_LENGTH, validateConceptBody } from "./validation.ts";

export type RedlineCode =
  | "static_code_fact"
  | "unverified_speculation"
  | "transient_flake"
  | "secret_detected"
  | "length_exceeded"
  | "missing_three_sections"
  | "unreadable_text";

export interface RedlineViolation {
  readonly code: RedlineCode;
  readonly message: string;
}

export interface ThreeSectionNoteInput {
  readonly conclusion: string;
  readonly boundary: string;
  readonly verification: string;
}

export interface WriteRedlineInput {
  readonly text: string;
  readonly verified?: boolean;
  readonly sections?: ThreeSectionNoteInput;
  readonly requireThreeSections?: boolean;
}

export interface WriteRedlineResult {
  readonly allowed: boolean;
  readonly violations: readonly RedlineViolation[];
  readonly formattedBody: string;
}

const STATIC_CODE_PATTERNS: readonly RegExp[] = [
  /(?:表|table)\s*[`'"\w.-]+\s*(?:包含|有|字段为|columns?\s*(?:are|include))/iu,
  /(?:类|class|interface)\s+[A-Za-z_][\w.]*\s*(?:继承|实现|extends|implements)\s+[A-Za-z_][\w.]*/iu,
  /(?:接口|路由|endpoint|route)\s*(?:路径|path)?\s*(?:是|为|is)\s*["'`]?(?:GET|POST|PUT|DELETE|PATCH)?\s*\/[\w/{}.-]+/iu,
  /(?:^|做法结论[：:]\s*)(?:本项目|这个项目|该项目|this project|the project)\s*(?:目前)?(?:使用|采用|基于)\s+(?:Spring|React|Vue|TypeScript|Java|Python|Go|MySQL|Redis|Node\.js|Next\.js|Express|FastAPI)\b/iu,
];

/** Behavioral constraint / quirk keywords exempt a statement from the static-tech-stack rejection. */
const CONSTRAINT_OR_QUIRK_SIGNAL = /(?:坑|怪癖|quirk|workaround|必须|禁止|严禁|避免|不要|超时|死锁|内存泄漏|兼容|冲突|回滚|失败|报错|排障|根因|约定|取舍|must|never|avoid|bug|crash|gotcha)/iu;

const TRANSIENT_FLAKE_PATTERN = /(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|ECONNREFUSED|socket hang up|HTTP\s*50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway|rate limit|偶发超时|偶发失败|网络抖动|节点抖动|临时网络)/iu;

const SPECULATION_PATTERN = /(?:(?:可能|大概|猜测|估计|疑似|或许)|(?:^|\s)(?:maybe|probably|might be|i guess|presumably)(?:\s|[,.!?:;]|$))/iu;

const SECRET_PATTERN = /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*[^\s]{6,}|\bbearer\s+[A-Za-z0-9._-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{16,}/iu;

/** Redline 1: Reject static facts trivially discoverable by reading source code. */
export function isStaticCodeFact(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || CONSTRAINT_OR_QUIRK_SIGNAL.test(trimmed)) return false;
  return STATIC_CODE_PATTERNS.some(pattern => pattern.test(trimmed));
}

/** Redline 3: Reject transient network or node flakes that are not durable knowledge. */
export function isTransientFlake(text: string): boolean {
  return TRANSIENT_FLAKE_PATTERN.test(text);
}

/** Redline 2: Reject unverified speculation unless explicitly verified by real execution/test. */
export function isUnverifiedSpeculation(text: string, verified: boolean): boolean {
  if (verified) return false;
  return SPECULATION_PATTERN.test(text);
}

/** Redline 4: Validate fixed 3-section note (做法结论 / 触发边界 / 验证方式) within 300 chars. */
export function validateThreeSectionNote(sections: ThreeSectionNoteInput): string {
  const conclusion = sections.conclusion.trim();
  const boundary = sections.boundary.trim();
  const verification = sections.verification.trim();
  if (!conclusion || !boundary || !verification) {
    throw new Error("note requires all 3 non-empty sections: conclusion, boundary, verification");
  }
  const formatted = `做法结论：${conclusion}\n触发边界：${boundary}\n验证方式：${verification}`;
  validateConceptBody(formatted, "note");
  if (formatted.length > CONCEPT_MAX_LENGTH) {
    throw new Error(`note exceeds ${CONCEPT_MAX_LENGTH} characters (${formatted.length})`);
  }
  return formatted;
}

/** Enforce all 4 write redlines deterministically before writing any durable context note. */
export function checkWriteRedlines(input: WriteRedlineInput): WriteRedlineResult {
  const violations: RedlineViolation[] = [];
  let formattedBody = input.text.trim();

  if (input.sections) {
    try {
      formattedBody = validateThreeSectionNote(input.sections);
    } catch (error) {
      const message = (error as Error).message;
      const code: RedlineCode = message.includes("3 non-empty sections")
        ? "missing_three_sections"
        : message.includes("exceeds")
          ? "length_exceeded"
          : "unreadable_text";
      violations.push({ code, message });
    }
  } else if (input.requireThreeSections) {
    violations.push({ code: "missing_three_sections", message: "three-section structure (conclusion, boundary, verification) is required" });
  } else {
    try {
      validateConceptBody(formattedBody, "note");
    } catch (error) {
      violations.push({ code: "unreadable_text", message: (error as Error).message });
    }
    if (formattedBody.length > CONCEPT_MAX_LENGTH) {
      violations.push({ code: "length_exceeded", message: `note exceeds ${CONCEPT_MAX_LENGTH} characters (${formattedBody.length})` });
    }
  }

  if (SECRET_PATTERN.test(formattedBody)) {
    violations.push({ code: "secret_detected", message: "note contains credential or secret material" });
  }
  const staticTarget = input.sections ? input.sections.conclusion : formattedBody;
  if (isStaticCodeFact(staticTarget) || (input.text.trim() && isStaticCodeFact(input.text))) {
    violations.push({ code: "static_code_fact", message: "static code structure or schema belongs in source code, not durable context" });
  }
  if (isTransientFlake(formattedBody)) {
    violations.push({ code: "transient_flake", message: "transient network or node flake must not be persisted as durable experience" });
  }
  if (isUnverifiedSpeculation(formattedBody, input.verified === true)) {
    violations.push({ code: "unverified_speculation", message: "unverified guess cannot be written; run verification first" });
  }

  return { allowed: violations.length === 0, violations, formattedBody };
}
