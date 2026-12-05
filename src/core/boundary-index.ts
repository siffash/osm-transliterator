export type BoundaryChainItem = { id: string; defaultLanguage?: string };

export const findChainDefaultLanguage = (chain: readonly BoundaryChainItem[]): string | undefined =>
  chain.find(item => item.defaultLanguage !== undefined && item.defaultLanguage.trim() !== "")
    ?.defaultLanguage;
