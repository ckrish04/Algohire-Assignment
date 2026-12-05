import { spawn } from "node:child_process";

export type PrintedAnswerParse = {
  answers: number[];
  questionCount: number;
  complete: boolean;
  ambiguous: boolean;
};

export function parsePrintedAnswers(text: string, expectedQuestions?: number): PrintedAnswerParse {
  const answersByQuestion = new Map<number, number>();
  const ambiguousQuestions = new Set<number>();
  const pattern = /(?:\bQ(?:UESTION)?\s*)?(\d{1,3})\s*[:.)=-]\s*[.,]*\s*([A-D1-4])(?=$|[\s,;|.]|\d{1,3}\s*[:.)=-])/gi;
  for (const match of text.matchAll(pattern)) {
    const question = Number(match[1]);
    const token = match[2].toUpperCase();
    const answer = /^[A-D]$/.test(token) ? token.charCodeAt(0) - 64 : Number(token);
    if (question < 1 || question > 500) continue;
    const previous = answersByQuestion.get(question);
    if (previous !== undefined && previous !== answer) ambiguousQuestions.add(question);
    else answersByQuestion.set(question, answer);
  }

  const questionCount = expectedQuestions ?? Math.max(0, ...answersByQuestion.keys());
  const unexpectedQuestion = expectedQuestions !== undefined &&
    [...answersByQuestion.keys()].some(question => question > expectedQuestions);
  const answers = Array.from({ length: questionCount }, (_, index) =>
    answersByQuestion.get(index + 1) ?? -1
  );
  return {
    answers,
    questionCount,
    complete: questionCount > 0 && answers.every(answer => answer !== -1) && !unexpectedQuestion,
    ambiguous: ambiguousQuestions.size > 0 || unexpectedQuestion
  };
}

export async function recognizePrintedAnswers(image: Buffer) {
  const child = spawn("tesseract", ["stdin", "stdout", "tsv", "-l", "eng", "--psm", "6"], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  let outputLength = 0;
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
  child.stdout.on("data", (chunk: Buffer) => {
    outputLength += chunk.length;
    if (outputLength > 4 * 1024 * 1024) child.kill("SIGKILL");
    else output.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code }));
  });
  child.stdin.end(image);

  try {
    const result = await exited;
    if (result.code !== 0) {
      const detail = Buffer.concat(errors).toString("utf8").trim();
      throw new Error(`Tesseract OCR failed${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
  } finally {
    clearTimeout(timeout);
  }

  const lines = Buffer.concat(output).toString("utf8").split(/\r?\n/).slice(1);
  const words: string[] = [];
  const confidences: number[] = [];
  for (const line of lines) {
    const columns = line.split("\t");
    if (columns.length < 12 || !columns[11].trim()) continue;
    const confidence = Number(columns[10]);
    if (Number.isFinite(confidence) && confidence >= 0) confidences.push(confidence);
    words.push(columns[11].trim());
  }
  return {
    text: words.join(" "),
    confidence: confidences.length
      ? confidences.reduce((sum, confidence) => sum + confidence, 0) / confidences.length
      : 0
  };
}

export function isSupportedImage(bytes: Buffer, mimeType: string) {
  if (mimeType === "image/png") {
    return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  return false;
}
