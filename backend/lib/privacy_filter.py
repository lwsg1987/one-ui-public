"""Run the ONNX Privacy Filter over stdin and return UTF-16 secret offsets."""
import json
import sys
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

WINDOW = 256
OVERLAP = 48
MAX_WINDOWS = 12
SCAN_SECONDS = 60.0


def transitions(labels):
    start = [0 if tag in ("O", "B", "S") else -np.inf for tag, _ in labels]
    end = [0 if tag in ("O", "E", "S") else -np.inf for tag, _ in labels]
    matrix = [
        [
            0
            if (
                (tag in ("O", "E", "S") and next_tag in ("O", "B", "S"))
                or (tag in ("B", "I") and name == next_name and next_tag in ("I", "E"))
            )
            else -np.inf
            for next_tag, next_name in labels
        ]
        for tag, name in labels
    ]
    return np.array(start), np.array(end), np.array(matrix)


class PrivacyFilter:
    def __init__(self, model_dir):
        config = json.loads((model_dir / "config.json").read_text(encoding="utf-8"))
        names = config["id2label"]
        self.labels = [names[str(i)].partition("-")[::2] for i in range(len(names))]
        self.start, self.end, self.transitions = transitions(self.labels)
        self.tokenizer = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        self.session = ort.InferenceSession(
            str(model_dir / "onnx/model_q4.onnx"),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )

    def decode(self, logits):
        scores = logits[0] + self.start
        history = []
        for token in logits[1:]:
            edges = scores[:, None] + self.transitions
            history.append(edges.argmax(axis=0))
            scores = edges.max(axis=0) + token
        path = [(scores + self.end).argmax()]
        for previous in reversed(history):
            path.append(previous[path[-1]])
        return reversed(path)

    def spans(self, text, budget):
        if not text:
            return [], False
        deadline = time.monotonic() + min(SCAN_SECONDS, budget)
        # Isolated surrogates from JSON occupy one UTF-16 unit even when replaced.
        text = "".join("\ufffd" if 0xD800 <= ord(c) <= 0xDFFF else c for c in text)
        encoded = self.tokenizer.encode(text, add_special_tokens=False)
        offsets = [0]
        for c in text:
            offsets.append(offsets[-1] + (2 if ord(c) > 0xFFFF else 1))
        spans = []
        step = WINDOW - OVERLAP
        token_count = len(encoded.ids)
        if not token_count:
            return [], False
        for first in range(0, min(token_count, MAX_WINDOWS * step), step):
            if time.monotonic() >= deadline:
                break
            last = min(first + WINDOW, token_count)
            ids = np.array([encoded.ids[first:last]], dtype=np.int64)
            logits = self.session.run(
                ["logits"], {"input_ids": ids, "attention_mask": np.ones_like(ids)}
            )[0][0]
            for label, (start, end) in zip(self.decode(logits), encoded.offsets[first:last]):
                tag, name = self.labels[label]
                if name != "secret":
                    continue
                if tag in ("B", "S"):
                    spans.append([offsets[start], offsets[end]])
                else:
                    old = spans[-1]
                    old[0] = min(old[0], offsets[start])
                    old[1] = max(old[1], offsets[end])
            if last == token_count:
                return [span for span in spans if span[0] < span[1]], False
        return [span for span in spans if span[0] < span[1]], True


def main():
    model = PrivacyFilter(Path(sys.argv[1]))
    if sys.argv[2:] == ['--ready']:
        print('{"ready":true}', flush=True)
    for line in sys.stdin:
        try:
            request = json.loads(line)
            spans, limited = model.spans(request["text"], request["budget"])
            print(json.dumps({"id": request["id"], "spans": spans, "limited": limited}), flush=True)
        except Exception:
            # Avoid putting request text or a library exception with input in logs.
            print("null", flush=True)


if __name__ == "__main__":
    main()
