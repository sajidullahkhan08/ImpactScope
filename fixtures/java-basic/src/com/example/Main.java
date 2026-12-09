package com.example;

import com.example.service.ReportService;

public class Main {
    public static void main(String[] args) {
        ReportService service = new ReportService(2.0);
        String report = service.buildReport(5.0);
        System.out.println(report);
    }
}
