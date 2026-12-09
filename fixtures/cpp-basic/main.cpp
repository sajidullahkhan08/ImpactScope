#include <cstdio>

#include "service.hpp"

int main() {
  geo::ReportService service(2.0);
  const double value = service.build_report(3.0, 2.0);
  std::printf("%f\n", value);
  return 0;
}
