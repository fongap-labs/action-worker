import { francAll } from "franc-min";
import { containsHan } from "./contains-han-characters.ts";
import { CliError } from "./runtime-command.ts";

const LANGUAGE_WORD = /\p{L}/u;
const HAN_CHARACTER = /\p{Script=Han}/u;
const KANA_CHARACTER = /[\u3040-\u30ff\u31f0-\u31ff]/u;
const HANGUL_CHARACTER = /\p{Script=Hangul}/u;

function cleanLanguageSample(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b(?:www\.)\S+/gi, " ")
    .replace(/\{\{?[^{}]+\}?\}/g, " ")
    .replace(/\$\{[^}]+\}/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isShortAsciiLanguageSample(value: string): boolean {
  if (!/^[\x20-\x7E]*$/.test(value)) return false;
  const words = value.match(/[A-Za-z]{2,}/g) ?? [];
  const letters = value.match(/[A-Za-z]/g) ?? [];
  return words.length < 8 || letters.length < 64;
}

/** Detect natural-language prose after the caller classifies its file and purpose. */
export function detectNaturalLanguage(
  value: string,
  options: { englishConfidenceThreshold?: number } = {}
): string | null {
  const sample = cleanLanguageSample(value);
  const letters = [...sample].filter((character) => LANGUAGE_WORD.test(character)).length;
  const words = sample.match(/[\p{L}]{2,}/gu) ?? [];
  const hanCount = [...sample].filter((character) => HAN_CHARACTER.test(character)).length;
  if (letters < 24 || (words.length < 4 && hanCount < 4)) return null;

  const guesses = francAll(sample, { minLength: 20 });
  const detected = guesses[0]?.[0] ?? "und";
  if (detected === "und") return null;
  if (
    hanCount >= 4 &&
    hanCount / letters >= 0.08 &&
    !KANA_CHARACTER.test(sample) &&
    !HANGUL_CHARACTER.test(sample)
  ) {
    return "cmn";
  }
  const englishConfidence = guesses.find(([language]) => language === "eng")?.[1] ?? 0;
  const englishConfidenceThreshold = options.englishConfidenceThreshold ?? 0.85;
  if (detected !== "eng" && englishConfidence >= englishConfidenceThreshold) return "eng";
  return detected;
}

export function assertEnglishText(label: string, value: string): void {
  const detected = isShortAsciiLanguageSample(value) ? null : detectNaturalLanguage(value);
  if (containsHan(value) || (detected && detected !== "eng")) {
    throw new CliError(
      `::error::${label} must use English engineering text; detected ${detected ?? "cmn"}.`,
      65
    );
  }
}
