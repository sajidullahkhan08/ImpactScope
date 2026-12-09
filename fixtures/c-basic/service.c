#include "service.h"
#include "geometry.h"

double report_area(double radius) {
    double exact = circle_area(radius);
    double coarse = square_area(radius);
    return exact + coarse;
}
