import { Provider as TooltipProvider } from "@radix-ui/react-tooltip";
import { fireEvent, getAllByRole, getByRole } from "@testing-library/dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider, createMemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type DapperTs } from "@thunderstore/dapper-ts";

import { PackageSearch } from "../PackageSearch";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Rating needs a toast provider and a session, paging needs neither.
vi.mock("@thunderstore/cyberstorm-forms", () => ({
  PackageLikeAction: () => undefined,
}));

const DEBOUNCE_MS = 300;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let router: ReturnType<typeof createMemoryRouter>;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function open(query = "") {
  router = createMemoryRouter(
    [
      {
        path: "/c/:communityId",
        element: createElement(PackageSearch, {
          listings: { count: 100, hasMore: true, results: [] },
          filters: {
            package_categories: [],
            sections: [
              { uuid: "mods", name: "Mods", slug: "mods", priority: 1 },
              { uuid: "packs", name: "Modpacks", slug: "packs", priority: 0 },
            ],
          },
          config: () => ({ apiHost: "" }),
          dapper: {} as DapperTs,
        }),
      },
    ],
    { initialEntries: [`/c/test/${query}`] }
  );
  await act(async () =>
    root.render(
      createElement(
        TooltipProvider,
        null,
        createElement(RouterProvider, { router })
      )
    )
  );
}

const wait = (ms = DEBOUNCE_MS) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const clickPage = (page: number) =>
  act(async () => getByRole(container, "link", { name: String(page) }).click());

// The filters render in the sidebar and in the drawer, and CSS hides at least
// one of them.
const clickSection = (name: string) =>
  act(async () =>
    getAllByRole(container, "radio", { name, hidden: true })[0].click()
  );

const typeSearch = (value: string) =>
  act(async () => {
    fireEvent.change(getByRole(container, "searchbox"), { target: { value } });
  });

/** The page in the URL and the one the pagination highlights. */
const paging = () => ({
  url: router.state.location.search,
  selected: getByRole(container, "link", { current: "page" }).textContent,
});

describe("PackageSearch paging after a filter change", () => {
  it("opens the page number that was open before the change", async () => {
    await open();
    await clickPage(2);
    await wait();
    expect(paging()).toEqual({ url: "?page=2", selected: "2" });

    await clickSection("Modpacks");
    await wait();
    expect(paging()).toEqual({ url: "?section=packs", selected: "1" });

    await clickPage(2);
    await wait();
    expect(paging()).toEqual({ url: "?section=packs&page=2", selected: "2" });
  });

  it("does the same when the page came from the address bar", async () => {
    await open("?page=2");

    await clickSection("Modpacks");
    await wait();
    expect(paging()).toEqual({ url: "?section=packs", selected: "1" });

    await clickPage(2);
    await wait();
    expect(paging()).toEqual({ url: "?section=packs&page=2", selected: "2" });
  });

  it("opens a page whose first click the change overruled", async () => {
    await open();
    await clickSection("Modpacks");
    await wait(DEBOUNCE_MS - 1);
    await clickPage(3);
    await wait();
    expect(paging()).toEqual({ url: "?section=packs", selected: "1" });

    await clickPage(3);
    await wait();
    expect(paging()).toEqual({ url: "?section=packs&page=3", selected: "3" });
  });

  it("stays on page 1 when a search is typed and erased at once", async () => {
    await open();
    await clickPage(2);
    await wait();
    await clickSection("Modpacks");
    await wait();

    await typeSearch("a");
    await typeSearch("");
    await wait();
    expect(paging()).toEqual({ url: "?section=packs", selected: "1" });
  });
});
