export type ScoringKey = {
  answers: (number[] | null)[];
  keyVersion: number;
  normalizationVersion: number;
  shiftMean: number;
  shiftStandardDeviation: number;
  overallMean: number;
  overallStandardDeviation: number;
};

export type NormalizationParameters = {
  shift: number;
  shiftMean: number;
  shiftStandardDeviation: number;
  overallMean: number;
  overallStandardDeviation: number;
};

export function scoreAnswers(answers: number[], key: ScoringKey) {
  const parameters = [
    key.shiftMean,
    key.shiftStandardDeviation,
    key.overallMean,
    key.overallStandardDeviation
  ];
  if (
    !parameters.every(Number.isFinite) ||
    key.shiftStandardDeviation <= 0 ||
    key.overallStandardDeviation < 0
  ) {
    throw new Error("normalization parameters must be finite with a positive shift standard deviation");
  }
  let raw = 0;
  let wrong = 0;
  for (let i = 0; i < key.answers.length; i++) {
    const correct = key.answers[i];
    if (correct === null) {
      raw += 1;
    } else if (answers[i] === undefined || answers[i] === -1) {
      continue;
    } else if (correct.includes(answers[i])) {
      raw += 1;
    } else {
      raw -= 0.25;
      wrong++;
    }
  }
  const normalised = Math.round(
    (((raw - key.shiftMean) / key.shiftStandardDeviation) *
      key.overallStandardDeviation + key.overallMean) * 100
  ) / 100;
  return { raw, normalised, wrong, keyVersion: key.keyVersion, normalizationVersion: key.normalizationVersion };
}
