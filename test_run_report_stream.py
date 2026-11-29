#!/usr/bin/env python

from dotenv import load_dotenv
from backend import make_state_key, run_report_stream

load_dotenv()


class MockCheckpointer:
    def __init__(self):
        self.states = {}

    def load_state(self, topic: str) -> dict:
        return self.states.get(topic, {})

    def save_state(self, topic: str, state: dict) -> None:
        self.states[topic] = state

    def close(self) -> None:
        pass


class MockCacheCheckpointer:
    def __init__(self):
        self.states = {}

    def load_state(self, topic: str) -> dict:
        return self.states.get(topic, {})

    def save_state(self, topic: str, state: dict, ttl_seconds: int = 86400) -> None:
        self.states[topic] = state

    def close(self) -> None:
        pass


topic = "Electric vehicle adoption in India"
user_settings = {"report_length": "short", "tone": "professional"}
checkpointer = MockCheckpointer()
cache_checkpointer = MockCacheCheckpointer()

print("Testing run_report_stream with mock checkpointers...")
try:
    completed = False
    for event, data in run_report_stream(
        topic,
        user_settings,
        checkpointer=checkpointer,
        cache_checkpointer=cache_checkpointer,
    ):
        print(f"Event: {event}")
        if event == "error":
            raise RuntimeError(data.get("message", "Unknown workflow error"))
        if event == "done":
            state = data.get("state", {})
            key = make_state_key(topic, user_settings)
            assert state.get("final_report"), "Expected non-empty final_report"
            assert checkpointer.load_state(key), "Expected state saved to checkpointer"
            assert cache_checkpointer.load_state(key), "Expected state saved to cache"
            print("Workflow completed successfully!")
            completed = True
            break

    if not completed:
        print("Workflow did not complete as expected.")
except Exception as e:
    import traceback
    print(f"Error during workflow execution: {e}")
    traceback.print_exc()