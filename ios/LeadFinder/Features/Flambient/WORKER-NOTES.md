# Flambient link worker notes

- FlambientLink.swift (finished by review: complete, Swift 6 clean), FlambientBookingMatch.swift, FlambientScene.swift (handleScenePhase) kept from previous worker; project.yml Info keys verified; xcodegen regenerated.
- Bookings: `appState.bookings.value` is `BookingsResponse?`. Use `FlambientBookingMatch.candidates(for: session, in: response)` / `bestMatch` / `shootName(for:)`.
- API: `FlambientLink.shared` (@Observable): nearbyMacs, connection (.idle/.browsing/.connecting/.connected/.needsPairing/.failed), status, lastStatusAt, shootDetails, lastError, pairedMac; start()/stop()/handleScenePhase(_:), pair(mac:code:), send(_:), refresh(), importSession(card:session:address:bookingId:), cancelImport(importID:), ejectCard(cardID:), planShoot(path:), requestShootDetail(path:), setStayAwake(_:), setAutoImport(_:).
- Final build: `** BUILD SUCCEEDED **`, no errors/warnings in Flambient files.
