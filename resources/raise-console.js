// Windows console hosts use the debug executable path as their initial window title.
// AppActivate accepts a title suffix; the private build directory makes it unique.
var shell = new ActiveXObject("WScript.Shell");
var sessionTitle = WScript.Arguments.Item(0);
shell.AppActivate(sessionTitle);
