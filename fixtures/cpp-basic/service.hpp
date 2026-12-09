#pragma once

#include "shapes.hpp"

namespace geo {

class ReportService {
 public:
  explicit ReportService(double factor);
  double build_report(double side, double radius) const;

 private:
  double factor_;
};

}  // namespace geo
