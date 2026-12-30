"""Run with python3 tests/review_progress.py on macOS/Linux after dotnet build web.
Uses a temporary library and fake PDF/model tools. No API key or network service needed.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

BACKUP_CLAUSES = {
    "backup_tax_flag": "The parcel maximum is the greater of its base and the alternate tax.",
    "backup_trigger": "If projected revenues fall below the required coverage, apply the alternative.",
    "backup_tax_text": "Increase the base tax proportionately until required coverage is restored.",
}


def exercise(base, root):
    def call(path, data=None, run=None, background=False):
        headers = {"Content-Type": "application/json"}
        if background:
            headers["Prefer"] = "respond-async"
        if run:
            headers["X-Extraction-Run"] = run
        request = Request(base + path, None if data is None else json.dumps(data).encode(), headers)
        try:
            response = urlopen(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read() or b"{}")

    def start(run, name="waiting.pdf", background=False):
        return call("/api/cfd-review/library", {"relativePath": name, "directPath": True}, run, background)

    def collect(run):
        for _ in range(100):
            code, body = call(f"/api/extract/{run}/progress")
            assert code == 200, body
            if body["finished"]:
                return call(f"/api/extract/{run}/result")
            time.sleep(.05)
        raise AssertionError("Background job did not finish")

    def wait(run, text):
        for _ in range(100):
            status, body = call(f"/api/extract/{run}/progress")
            if status == 200 and text in body["step"]:
                return body["history"]
            time.sleep(.05)
        raise AssertionError((text, status, body))

    def cancel(run, pending):
        assert call(f"/api/extract/{run}/cancel", {})[0] == 202
        assert pending.result(timeout=3)[0] == 499
        assert call(f"/api/extract/{run}/progress")[0] == 404

    with ThreadPoolExecutor(2) as pool:
        first, second = str(uuid4()), str(uuid4())
        active = pool.submit(start, first)
        history = wait(first, "Tesseract")
        assert "Page 1 of 1" in history[-1]["step"]
        assert any("Rendering" in h["step"] for h in history)
        assert call(f"/api/extract/{first}/progress?after={len(history)}")[1]["history"] == []
        assert start(first)[0] == 409
        queued = pool.submit(start, second)
        wait(second, "available extractor")
        cancel(second, queued)
        cancel(first, active)
        status, error = start(str(uuid4()), "text.pdf")
        assert status == 422 and "rate limit" in error["error"], error
        assert "Waiting for" in error["error"] and "private" not in error["error"]


    # No client request stays open after acceptance. A later connection can
    # inspect and cancel both the active job and an independently queued job.
    active, queued = str(uuid4()), str(uuid4())
    assert start(active, background=True) == (202, {"id": active})
    wait(active, "Tesseract")
    assert call(f"/api/extract/{active}/result")[0] == 202
    assert start(active, background=True)[0] == 409
    assert start(queued, background=True)[0] == 202
    wait(queued, "available extractor")
    for run in (queued, active):
        assert call(f"/api/extract/{run}/cancel", {})[0] == 202
        assert collect(run)[0] == 499
        assert call(f"/api/extract/{run}/cancel", {})[0] == 409

    # A malformed quantity must preserve the whole linked review, including
    # evidence and rows on both sides of the error. Retry with no model present.
    rate = dict(max_tax_rate="1124", max_tax_unit="per unit", backup_tax_flag=False,
                facts={}, pattern={}, evidence=[])
    bad = dict(rate, max_tax_qty="Parcel acreage", evidence=[
        dict(field_name="max_tax_qty", quote="special tax", page=1)])
    schedule = dict(backup_tax_flag=False, facts={}, evidence=[], rate_type_id=1,
                    rates=[rate, rate, bad, rate])
    fixture = root / "model.json"
    fixture.write_text(json.dumps(dict(schedules=[schedule], issues=[])))
    draft_id = str(uuid4())
    assert start(draft_id, "text.pdf", background=True)[0] == 202
    status, error = collect(draft_id)
    fixture.unlink()
    assert status == 422 and "R3.max_tax_qty" in error["error"], error
    draft = error["draft"]
    assert not draft["insertsSql"] and not draft["sqlRows"]
    assert draft["sourceHash"] and draft["extractionModel"]
    review = draft["rawReview"]
    assert review["review_context"]["evidence"][0]["record_key"] == "R3"
    assert [r["rate_key"] for r in review["cfd_rates"]] == ["R1", "R2", "R3", "R4"]
    assert review["cfd_rates"][2]["max_tax_qty"] == "Parcel acreage"
    assert call("/api/cfd-review/validate", {"reviewJson": json.dumps(review)})[0] == 400
    review["cfd_rates"][2]["max_tax_qty"] = "2.5"
    status, result = call("/api/cfd-review/validate", {"reviewJson": json.dumps(review)})
    assert status == 200 and result["insertsSql"], result
    assert [r["max_tax_qty"] for r in result["sqlRows"]["cfd_rates"]] == ["1", "1", "2.5", "1"]


    # Re-reading a finished result must not invoke the model again.
    bad["max_tax_qty"] = "2.5"
    bad["land_use"] = "Residential " * 10
    schedule.update(escalation_type_id=12, escalation_index_period="M12",
                    evidence=[dict(field_name="escalation_index_period", page=1, quote="December CPI")])
    fixture.write_text(json.dumps(dict(schedules=[schedule], issues=[])))
    success_id = str(uuid4())
    assert start(success_id, "text.pdf", background=True)[0] == 202
    status, result = collect(success_id)
    fixture.unlink()
    assert status == 200 and result["insertsSql"]
    assert result["sqlRows"]["cfd_schedules"][0]["escalation_index_period"] == "M12"
    assert "'M12'" in result["insertsSql"]
    assert result["sqlRows"]["cfd_rates"][2]["land_use"] == bad["land_use"]
    assert bad["land_use"] not in result["insertsSql"]
    assert any(i.get("kind") == "sql_shortening" and i["path"] == "Rate 3.land_use"
               for i in result["reviewContext"]["issues"])
    assert collect(success_id) == (status, result)
    edited = result["rawReview"]
    edited["cfd_rates"][2]["land_use"] = "Single Family"
    status, updated = call("/api/cfd-review/validate", {"reviewJson": json.dumps(edited)})
    assert status == 200 and "Single Family" in updated["insertsSql"]
    assert not any(i.get("kind") == "sql_shortening" for i in updated["reviewContext"]["issues"])
    edited["cfd_rates"][2].update(class_land_use="Single Family Detached", land_use="Residential")
    status, migrated = call("/api/cfd-review/validate", {"reviewJson": json.dumps(edited)})
    assert status == 200 and "[class_land_use]" not in migrated["insertsSql"]
    for data in (migrated["rawReview"], migrated["sqlRows"]):
        row = data["cfd_rates"][2]
        assert row["land_use"] == "Single Family Detached" and "class_land_use" not in row

    schedule.update(escalation_type_id=None, escalation_index_period=None, escalation_rate_max="0.04",
                    facts=dict(complex_escalation=True, escalation_exception="discretionary"),
                    evidence=[dict(field_name="escalation_type_id", page=1,
                                   quote="The Administrator may increase the maximum by up to 4%.")])
    fixture.write_text(json.dumps(dict(schedules=[schedule], issues=[])))
    run = str(uuid4())
    assert start(run, "text.pdf", background=True)[0] == 202
    status, result = collect(run)
    fixture.unlink()
    assert status == 200, result
    for response in (result, call("/api/cfd-review/validate",
                                  {"reviewJson": json.dumps(result["rawReview"])})[1]):
        assert response["manifest"]["escalation_profile"]["status"] == "discretionary"
        assert response["reviewContext"]["schedule_facts"][0]["escalation_exception"] == "discretionary"
        assert response["sqlRows"]["cfd_schedules"][0]["escalation_type_id"] is None
    assert start(success_id, "text.pdf", background=True)[0] == 409

    developed = dict(rate, backup_tax_flag=True, backup_tax_text="max(base, alternate)",
                     facts=dict(backup_basis="inferred"),
                     evidence=[dict(field_name=k, page=1, quote=v) for k, v in BACKUP_CLAUSES.items()])
    schedule.update(backup_tax_flag=False, rates=[developed, rate])
    fixture.write_text(json.dumps(dict(schedules=[schedule], issues=[])))
    run = str(uuid4())
    assert start(run, "text.pdf", background=True)[0] == 202
    status, result = collect(run)
    fixture.unlink()
    assert status == 200, result
    for response in (result, call("/api/cfd-review/validate",
                                  {"reviewJson": json.dumps(result["rawReview"])})[1]):
        assert response["sqlRows"]["cfd_schedules"][0]["backup_tax_flag"] is True
        assert response["rawReview"]["cfd_schedules"][0]["backup_tax_flag"] is True
        assert [r["backup_tax_flag"] for r in response["sqlRows"]["cfd_rates"]] == [True, False]
        assert response["reviewContext"]["rate_facts"][0]["backup_basis"] == "inferred"

    review = result["rawReview"]
    for manual, rate_flag, expected in [(False, True, False), (True, False, True), (None, False, False)]:
        fact = review["review_context"]["schedule_facts"][0]
        if manual is None:
            del fact["manual_backup_tax_flag"]
        else:
            fact["manual_backup_tax_flag"] = True
            review["cfd_schedules"][0]["backup_tax_flag"] = manual
        review["cfd_rates"][0]["backup_tax_flag"] = rate_flag
        for _ in range(2):
            status, response = call("/api/cfd-review/validate", {"reviewJson": json.dumps(review)})
            assert status == 200, response
            review = response["rawReview"]
            for data in (review, response["sqlRows"]):
                assert data["cfd_schedules"][0]["backup_tax_flag"] is expected
                assert [r["backup_tax_flag"] for r in data["cfd_rates"]] == [rate_flag, False]


if __name__ == "__main__":
    web = Path(__file__).resolve().parents[1] / "web"
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        (root / "waiting.pdf").write_text("scan")
        (root / "text.pdf").write_text("text")
        for name, body in {
            "pdfinfo": "echo 'Pages: 1'",
            "pdftotext": 'if grep -q text "$6"; then echo "special tax each July 1 based on December CPI. The Administrator may increase the maximum by up to 4%. ' + " ".join(BACKUP_CLAUSES.values()) + "a"*400 + '"; fi',
            "pdftoppm": 'for prefix do :; done; touch "$prefix-1.png"',
            "tesseract": "exec sleep 15",
            "model": 'if test -f "$0.json"; then cat "$0.json"; else echo private rate_limit >&2; exit 1; fi',
        }.items():
            tool = root / name
            tool.write_text("#!/bin/sh\n" + body + "\n")
            tool.chmod(0o700)
        env = dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"],
                   MELLOROOS_RMA_LIBRARY_ROOT=folder, MELLOROOS_BAML_PATH=str(root / "model"),
                   MELLOROOS_WEB_REQUIRE_LOGIN="false", MELLOROOS_WEB_BEHIND_LOCAL_PROXY="false",
                   Logging__LogLevel__Default="Warning", **{"Logging__LogLevel__Microsoft.Hosting.Lifetime": "Information"},
                   OPENAI_API_KEY="test")
        with subprocess.Popen(["dotnet", "bin/Debug/net10.0/MelloRoos.Web.dll",
                               "--urls", "http://127.0.0.1:0"], env=env, cwd=web,
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                address = next(line.split("Now listening on: ")[1].strip()
                               for line in server.stdout if "Now listening on:" in line)
                exercise(address, root)
                print("Review progress checks passed")
            finally:
                server.terminate()
