"""FastAPI lifespan shutdown ordering and HTTP client teardown tests."""

import asyncio

from fastapi import FastAPI
import pytest

from app import main

LOOP_ATTRS = (
    "subtitle_poll_loop",
    "ready_poll_loop",
    "throttle_loop",
    "housekeeping_loop",
    "auto_update_loop",
)


def _patch_startup_hooks(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(main, "load_maintenance_state", lambda: None)


async def test_lifespan_drains_all_five_loops_before_closing_http_clients(
    monkeypatch: pytest.MonkeyPatch,
):
    """lifespan() awaits all five cancelled background tasks before closing HTTP pools."""
    _patch_startup_hooks(monkeypatch)
    events: list[str] = []
    started = {name: asyncio.Event() for name in LOOP_ATTRS}

    def _make_loop(name: str):
        async def _loop() -> None:
            started[name].set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                # Yield a couple of event-loop turns to simulate async cleanup
                # before exiting so a non-draining shutdown would race ahead.
                await asyncio.sleep(0)
                await asyncio.sleep(0)
                events.append(f"exited:{name}")
                raise

        return _loop

    for name in LOOP_ATTRS:
        monkeypatch.setattr(main, name, _make_loop(name))

    async def fake_close_http_client() -> None:
        events.append("close_http_client")

    async def fake_gemini_aclose() -> None:
        events.append("gemini.aclose")

    monkeypatch.setattr(main, "close_http_client", fake_close_http_client)
    monkeypatch.setattr(main.gemini, "aclose", fake_gemini_aclose)

    async with main.lifespan(FastAPI()):
        await asyncio.gather(*(ev.wait() for ev in started.values()))

    assert "close_http_client" in events
    assert "gemini.aclose" in events
    close_http_idx = events.index("close_http_client")
    gemini_close_idx = events.index("gemini.aclose")
    for name in LOOP_ATTRS:
        exited_idx = events.index(f"exited:{name}")
        assert exited_idx < close_http_idx
        assert exited_idx < gemini_close_idx


async def test_lifespan_closes_both_clients_when_background_loop_raises_on_shutdown(
    monkeypatch: pytest.MonkeyPatch,
):
    """An unexpected error in a background loop during shutdown still closes both clients."""
    _patch_startup_hooks(monkeypatch)
    events: list[str] = []
    started = {name: asyncio.Event() for name in LOOP_ATTRS}

    def _make_loop(name: str, *, fail_on_cancel: bool = False):
        async def _loop() -> None:
            started[name].set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                await asyncio.sleep(0)
                events.append(f"exited:{name}")
                if fail_on_cancel:
                    raise RuntimeError(f"{name} boom")
                raise

        return _loop

    for i, name in enumerate(LOOP_ATTRS):
        monkeypatch.setattr(main, name, _make_loop(name, fail_on_cancel=(i == 0)))

    async def fake_close_http_client() -> None:
        events.append("close_http_client")

    async def fake_gemini_aclose() -> None:
        events.append("gemini.aclose")

    monkeypatch.setattr(main, "close_http_client", fake_close_http_client)
    monkeypatch.setattr(main.gemini, "aclose", fake_gemini_aclose)

    async with main.lifespan(FastAPI()):
        await asyncio.gather(*(ev.wait() for ev in started.values()))

    assert "close_http_client" in events
    assert "gemini.aclose" in events
    close_http_idx = events.index("close_http_client")
    gemini_close_idx = events.index("gemini.aclose")
    for name in LOOP_ATTRS:
        assert events.index(f"exited:{name}") < close_http_idx
        assert events.index(f"exited:{name}") < gemini_close_idx


@pytest.mark.parametrize("failing_closer", ["shared", "gemini"])
async def test_lifespan_guards_each_client_close_independently(
    monkeypatch: pytest.MonkeyPatch,
    failing_closer: str,
):
    """A failure closing one HTTP client does not prevent closing the other."""
    _patch_startup_hooks(monkeypatch)
    calls: list[str] = []

    async def _idle_loop() -> None:
        await asyncio.sleep(60)

    for name in LOOP_ATTRS:
        monkeypatch.setattr(main, name, _idle_loop)

    async def fake_close_http_client() -> None:
        calls.append("close_http_client")
        if failing_closer == "shared":
            raise RuntimeError("shared close failed")

    async def fake_gemini_aclose() -> None:
        calls.append("gemini.aclose")
        if failing_closer == "gemini":
            raise RuntimeError("gemini close failed")

    monkeypatch.setattr(main, "close_http_client", fake_close_http_client)
    monkeypatch.setattr(main.gemini, "aclose", fake_gemini_aclose)

    async with main.lifespan(FastAPI()):
        await asyncio.sleep(0)

    assert calls == ["close_http_client", "gemini.aclose"]
