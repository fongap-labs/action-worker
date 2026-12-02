const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

export function containsHan(value: string): boolean {
  return HAN.test(value);
}
