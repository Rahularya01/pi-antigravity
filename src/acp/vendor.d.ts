declare module "@mixmark-io/domino" {
  export interface DominoElement {
    tagName: string;
    textContent: string | null;
    innerHTML: string;
    getAttribute(name: string): string | null;
    querySelector(selector: string): DominoElement | null;
    querySelectorAll(selector: string): ArrayLike<DominoElement>;
    remove(): void;
  }

  export interface DominoDocument {
    title: string;
    body: DominoElement | null;
    documentElement: DominoElement | null;
    querySelector(selector: string): DominoElement | null;
    querySelectorAll(selector: string): ArrayLike<DominoElement>;
  }

  export function createDocument(html?: string): DominoDocument;
}

declare module "turndown-plugin-gfm" {
  import type TurndownService from "turndown";
  export const gfm: TurndownService.Plugin;
}
