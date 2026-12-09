package com.example.service;

import com.example.geometry.Circle;
import com.example.geometry.GeometryUtils;

public class ReportService {
    private final double factor;

    public ReportService(double factor) {
        this.factor = factor;
    }

    public String buildReport(double radius) {
        Circle circle = new Circle(radius);
        double area = circle.area();
        double scaled = circle.scaledArea(factor);
        double square = GeometryUtils.squareArea(radius);
        return String.format("circle=%.2f square=%.2f scaled=%.2f", area, square, scaled);
    }
}
