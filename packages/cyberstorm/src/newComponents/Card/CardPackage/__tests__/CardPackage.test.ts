import { Provider as TooltipProvider } from "@radix-ui/react-tooltip";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { type PackageListing } from "@thunderstore/dapper/types";

import { CardPackage } from "../CardPackage";

function renderCard(categoryCount: number) {
  const packageData: PackageListing = {
    categories: Array.from({ length: categoryCount }, (_, i) => ({
      id: String(i),
      name: `Category ${i}`,
      slug: `category-${i}`,
    })),
    community_identifier: "test-community",
    description: "",
    download_count: 0,
    icon_url: null,
    is_deprecated: false,
    is_nsfw: false,
    is_pinned: false,
    last_updated: "2026-01-01T00:00:00Z",
    name: "Test_Package",
    namespace: "TestTeam",
    rating_count: 0,
    size: 0,
  };
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(CardPackage, { packageData, isLiked: false })
    )
  );
}

const readToggles = (html: string) =>
  [...html.matchAll(/card-package__more--(\w+)[^>]*>([^<]*)</g)].map(
    ([, width, label]) => `${width} ${label}`
  );

const countClass = (html: string, className: string) =>
  html.split(/["\s]/).filter((token) => token === className).length;

describe("CardPackage categories", () => {
  it.each([
    { count: 0, toggles: [] },
    { count: 1, toggles: [] },
    { count: 4, toggles: ["narrow +3"] },
    { count: 5, toggles: ["wide +1", "narrow +4"] },
    { count: 16, toggles: ["wide +12", "narrow +15"] },
  ])("collapses $count categories into $toggles", ({ count, toggles }) => {
    expect(readToggles(renderCard(count))).toEqual(toggles);
  });

  it("hides exactly as many tags as each toggle counts", () => {
    const html = renderCard(16);
    const hiddenWide = countClass(html, "card-package__tag--extra");
    const hiddenNarrow =
      hiddenWide + countClass(html, "card-package__tag--extra-narrow");

    expect([hiddenWide, hiddenNarrow]).toEqual([12, 15]);
  });
});
