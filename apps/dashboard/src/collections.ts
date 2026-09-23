import {
  BookBookmark01Icon,
  CheckListIcon,
  JusticeScale01Icon,
  Layers01Icon,
  LegalDocument01Icon,
  Task01Icon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "./ui/Icon.js";

/** The server's collections (apps/server/src/company/collections.ts), with their icons. */
export const COLLECTIONS: readonly {
  key: string;
  title: string;
  icon: IconSvgElement;
  blurb: string;
}[] = [
  {
    key: "requirements",
    title: "Requirements",
    icon: CheckListIcon,
    blurb: "What the product must do, and how it's accepted.",
  },
  {
    key: "architecture",
    title: "Architecture",
    icon: Layers01Icon,
    blurb: "Components and the constraints they work within.",
  },
  {
    key: "contracts",
    title: "Contracts",
    icon: LegalDocument01Icon,
    blurb: "Interfaces other work relies on.",
  },
  {
    key: "decisions",
    title: "Decisions",
    icon: JusticeScale01Icon,
    blurb: "Choices made, and why.",
  },
  {
    key: "tasks",
    title: "Tasks",
    icon: Task01Icon,
    blurb: "Work to build, and the checks that prove it.",
  },
  {
    key: "reference",
    title: "Reference",
    icon: BookBookmark01Icon,
    blurb: "Source documents the approved context was drawn from.",
  },
];

export function collectionMeta(key: string) {
  return COLLECTIONS.find((c) => c.key === key);
}
