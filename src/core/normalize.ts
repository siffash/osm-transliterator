export const normalizeText = (text: string): string => text.normalize("NFC").trim();

export const normalizeForComparison = (text: string): string => normalizeText(text).toLowerCase();

export type TaggedFeature = { tags: Record<string, string> };

const isNameKey = (key: string) => key === "name" || key.startsWith("name:");

export const readNameTags = (feature: TaggedFeature): Map<string, string> => {
  const names = new Map<string, string>();
  for (const [key, raw] of Object.entries(feature.tags)) {
    if (!isNameKey(key)) continue;
    const value = normalizeText(raw);
    if (value !== "") names.set(key, value);
  }
  return names;
};
