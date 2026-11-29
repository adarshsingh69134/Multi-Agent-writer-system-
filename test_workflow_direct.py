#!/usr/bin/env python

from dotenv import load_dotenv
from backend import make_state_key, new_state, workflow

load_dotenv()


class MockCheckpointer:
    def __init__(self):
        self.states = {}

    def save_state(self, topic: str, state: dict) -> None:
        self.states[topic] = state

    def load_state(self, topic: str) -> dict:
        return self.states.get(topic, {})

    def close(self) -> None:
        pass


topic = "Advancements in Quantum Computing"
user_settings = {"report_length": "short", "tone": "professional"}
key = make_state_key(topic, user_settings)

state = new_state(topic, user_settings)
final_state = dict(state)
checkpointer = MockCheckpointer()

print("Testing workflow.stream() directly...")
try:
    checkpointer.save_state(key, final_state)

    for update in workflow.stream(state, stream_mode="updates"):
        print(f"Event: {list(update.keys())}")
        for _, changes in update.items():
            if isinstance(changes, dict):
                final_state.update(changes)

    if final_state.get("error"):
        raise RuntimeError(final_state["error"])

    checkpointer.save_state(key, final_state)
    assert final_state.get("final_report"), "Expected non-empty final_report"
    print("Workflow completed successfully!")
except Exception as e:
    import traceback
    print(f"Error during workflow execution: {e}")
    traceback.print_exc()