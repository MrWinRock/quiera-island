import { afterEach, expect, it, vi } from "vitest";
import { refreshAgentsUsage } from "../../ipc/agents";
import { reloadUsage } from "./store";

vi.mock("../../ipc/agents", () => ({ refreshAgentsUsage: vi.fn() }));
const request = vi.mocked(refreshAgentsUsage);

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  request.mockReset();
});

it("keeps one refresh in flight even for an immediate reply", async () => {
  vi.useFakeTimers();
  request.mockResolvedValue([]);
  const pending = reloadUsage();
  await vi.advanceTimersByTimeAsync(300);
  await reloadUsage();
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  await pending;
});

it("allows retry after a hung or rejected refresh", async () => {
  vi.useFakeTimers();
  request.mockImplementationOnce(() => new Promise(() => {})).mockRejectedValue(new Error("offline"));
  const pending = reloadUsage();
  await vi.advanceTimersByTimeAsync(12_000);
  await pending;
  const retry = reloadUsage();
  await vi.advanceTimersByTimeAsync(400);
  await retry;
  expect(request).toHaveBeenCalledTimes(2);
});
