import { describe, it, expect, vi } from "vitest";
import { ConnectedDataGrid } from "./emerald";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("ConnectedDataGrid", () => {
  it("keeps the latest data order when renders overlap", async () => {
    const firstRenderGate = deferred<void>();
    const secondRenderGate = deferred<void>();
    const appliedSnapshots: string[][] = [];

    const screen = {
      setContent: vi.fn(async (_containerId: string, ...children: any[]) => {
        const snapshot = children.map((row: any) => row.children?.[0]?.props?.text ?? "");
        appliedSnapshots.push(snapshot);

        if (snapshot[0] === "1") {
          await firstRenderGate.promise;
        } else {
          await secondRenderGate.promise;
        }
      }),
      setText: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      win: {
        bindHandler: vi.fn(),
      },
    };

    const grid = new ConnectedDataGrid({
      id: "grid-test",
      columns: [{ key: "no", label: "No" }],
      data: [{ no: 1 }],
    });

    (grid as any).screen = screen;

    const firstRenderPromise = (grid as any).render();
    await Promise.resolve();

    const secondRenderPromise = grid.setData([{ no: 2 }]);
    await Promise.resolve();

    secondRenderGate.resolve();
    await Promise.resolve();
    firstRenderGate.resolve();

    await Promise.all([firstRenderPromise, secondRenderPromise]);

    expect(appliedSnapshots[appliedSnapshots.length - 1]).toEqual(["2"]);
  });
});

describe("Window.alert images (QR kode dashboard)", () => {
  it("SVG dirender sebagai <img> data URI di bawah pesan; caption di-escape", async () => {
    const { Window } = await import("./emerald");
    let mounted: any = null;
    let clickHandler: (() => Promise<void>) | null = null;
    const fake = {
      mount: vi.fn(async (node: any) => {
        mounted = node;
      }),
      onClick: vi.fn((_id: string, handler: () => Promise<void>) => {
        clickHandler = handler;
      }),
      unmount: vi.fn(async () => {}),
      flush: vi.fn(async () => {}),
    };
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0,0h1v1h-1z"/></svg>';
    const done = (Window.prototype.alert as any).call(fake, "Dashboard", "kode", {
      images: [{ svg, caption: "<b>pindai</b>" }],
    });
    await Promise.resolve();
    const box = mounted.children[0];
    const html: string = box.children.find((c: any) => typeof c.props?.innerHTML === "string").props.innerHTML;
    expect(html).toContain(`src="data:image/svg+xml,${encodeURIComponent(svg)}"`);
    expect(html).toContain("&#60;b&#62;pindai&#60;/b&#62;");
    expect(html).not.toContain("<b>");
    await clickHandler!();
    await done;
  });
});
