## Quick start with Docker (Linux, Windows, Mac)

Only Docker is needed:

- **Linux:** `sudo apt-get install -y docker.io docker-compose`, then
  `sudo usermod -aG docker $USER` and log out and in again
- **Windows / Mac:** install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it

```bash
git clone git@github.com:DenizIsikli/Tenure-CEP-Engine.git
cd Tenure-CEP-Engine/DCR
docker compose up --build
```

This starts Siddhi, the PAIS and the poller, and plays through a demo case:

1. `case-setup` creates `case1`, moves it to the final year and requests the assessment.
   Siddhi logs an `ALERT` (PAIS → CEP), and the assessment is blocked.
2. The poller sends the researcher's publications through Siddhi to the PAIS, which executes
   _Update research output_ and _Check assessment material is complete_ (CEP → PAIS).
3. `case-finish` executes the assessment, the positive outcome and the transfer, and writes
   the event log to `output/p4_log.xes`.

All components also write their steps to one shared proof log, `p4_proof_log.txt`, on your
Desktop (or in the folder given by `LOG_DIR`, e.g. `LOG_DIR=./logs docker compose up --build`).

Stop with Ctrl+C, clean up with `docker compose down`.

Upload `output/p4_log.xes` and `pais/p4_career_advancement_tobe.xml` to the conformance
checker at https://processdoctor.compute.dtu.dk/.
