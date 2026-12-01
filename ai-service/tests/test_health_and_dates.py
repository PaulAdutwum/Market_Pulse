from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services.tariff_data import TariffDataService


def test_health_returns_ok():
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


@pytest.mark.parametrize(
    ("end", "timeframe", "expected"),
    [
        (datetime(2026, 3, 15), "6m", datetime(2025, 9, 15)),  # crosses a year boundary
        (datetime(2026, 1, 10), "1m", datetime(2025, 12, 10)),
        (datetime(2024, 2, 29), "1y", datetime(2023, 2, 28)),  # leap day clamps
        (datetime(2025, 8, 31), "6m", datetime(2025, 2, 28)),  # month-end clamps
        (datetime(2026, 5, 1), "unknown", datetime(2025, 5, 1)),  # defaults to 1y
    ],
)
def test_calculate_start_date(end, timeframe, expected):
    assert TariffDataService.calculate_start_date(end, timeframe) == expected
