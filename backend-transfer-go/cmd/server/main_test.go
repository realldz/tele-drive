package main

import "testing"

func TestDynamicCORSAllowList_BareHostAndFullOrigin(t *testing.T) {
	d := newDynamicCORSAllowList([]string{"app.example.com", "https://portal.example.com/"})

	allowedCases := []string{
		"https://app.example.com",
		"http://app.example.com",
		"HTTPS://APP.EXAMPLE.COM/",
		"https://portal.example.com",
	}
	for _, origin := range allowedCases {
		ok, err := d.AllowOrigin(origin)
		if err != nil || !ok {
			t.Errorf("AllowOrigin(%q) = (%v, %v), want (true, nil)", origin, ok, err)
		}
	}

	deniedCases := []string{
		"",
		"https://evil.example.com",
		"http://portal.example.com", // explicit https scheme must not match http
	}
	for _, origin := range deniedCases {
		ok, err := d.AllowOrigin(origin)
		if err != nil || ok {
			t.Errorf("AllowOrigin(%q) = (%v, %v), want (false, nil)", origin, ok, err)
		}
	}
}
