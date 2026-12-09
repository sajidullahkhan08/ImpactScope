#include "service.hpp"

#include "geometry.hpp"

namespace geo {

ReportService::ReportService(double factor) : factor_(factor) {}

double ReportService::build_report(double side, double radius) const {
  Circle circle(radius);
  const double area = circle.area();
  const double square = square_area(side);
  return area + square + factor_;
}

}  // namespace geo
