import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render, stubGlobal, type Screen } from "../../../test/render";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

// The observer never reports the video as visible, so it keeps preload="none" and never
// requests these fake URLs; the test fires the media events itself.
class HiddenIntersectionObserver {
  observe() {}
  disconnect() {}
}

function expectVideoSrc(screen: Screen, src: string) {
  return expect.element(screen.getByLabelText("clip")).toHaveAttribute("src", src);
}

async function loadMetadata(screen: Screen) {
  await act(() => {
    screen.getByLabelText("clip").element().dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("MediaVideoPlayer", () => {
  it("cancels the metadata request when the player closes", async () => {
    const session = cdp();
    const paused = vi.fn();
    session.on("Fetch.requestPaused", paused);
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-video.mp4" }] });
      await using screen = await render(
        <StrictMode>
          <MediaVideoPlayer src="/pending-video.mp4" label="clip" preload="metadata" />
        </StrictMode>,
      );
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
      await expectVideoSrc(screen, "/pending-video.mp4");
      const video = screen.getByLabelText("clip").element() as HTMLVideoElement;
      // A request stopped by Fetch interception can lack Network.loadingFailed.
      // Observe the media element's abort event while the metadata request is still pending.
      const aborted = vi.fn();
      video.addEventListener("abort", aborted, { once: true });
      await screen.unmount();
      await vi.waitFor(() => {
        expect(aborted).toHaveBeenCalledOnce();
        expect(video.getAttribute("src")).toBeNull();
        expect(video.isConnected).toBe(false);
      });
    } finally {
      session.off("Fetch.requestPaused", paused);
      await session.send("Fetch.disable");
    }
  });

  it("keeps a loaded paused video when only its URL is re-signed", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(
      <MediaVideoPlayer src="/asset/first/clip.mp4" label="clip" revision="file-1" />,
    );
    await loadMetadata(screen);

    await screen.rerender(
      <MediaVideoPlayer src="/asset/renewed/clip.mp4" label="clip" revision="file-1" />,
    );
    await expectVideoSrc(screen, "/asset/first/clip.mp4");

    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");

    // A second re-sign while the changed file is still loading must not restart that load.
    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed-renewed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");
  });
});
