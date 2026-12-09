"""Entry point for the Python dependency fixture."""

from service import ReportService


def run(side, radius):
    service = ReportService(2)
    report = service.build_report(side, radius)
    summary = service.summarize(report)
    return summary


if __name__ == "__main__":
    print(run(3, 2))
