#!/usr/bin/env python

from dotenv import load_dotenv
from backend import run_report_stream

load_dotenv()

topic = "Impact of AI on healthcare diagnostics"
user_settings = {"report_length": "short", "tone": "professional"}

print("Testing run_report_stream...")
try:
    completed = False
    for event, data in run_report_stream(topic, user_settings):
        print(f"Event: {event}")
        if event == "progress":
            print(f"Node: {data.get('node')}")
        elif event == "error":
            raise RuntimeError(data.get("message", "Unknown workflow error"))
        elif event == "done":
            state = data.get("state", {})
            assert state.get("final_report"), "Expected non-empty final_report"
            print("Workflow completed successfully!")
            completed = True
            break

    if not completed:
        print("Workflow did not reach 'done' event.")
except Exception as e:
    import traceback
    print(f"Error during workflow execution: {e}")
    traceback.print_exc()