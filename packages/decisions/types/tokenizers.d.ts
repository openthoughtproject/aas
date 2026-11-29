// The part of @huggingface/tokenizers that AAS uses. The package's own declarations import their siblings
// without file extensions, which NodeNext cannot resolve, so its types arrive unusable; this states them.
export class Tokenizer {
  constructor(tokenizerJson: object, tokenizerConfig: object);
  encode(text: string, options?: { add_special_tokens?: boolean }): { ids: number[] };
  token_to_id(token: string): number | undefined;
}
