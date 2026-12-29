; CashWatch – קובץ התקנה ל-Windows (Inno Setup 6). נבנה אוטומטית ב-GitHub Actions (.github/workflows/build-windows.yml).
; התקנה למשתמש הנוכחי בלבד (בלי הרשאות מנהל), כולל Node מובנה. נתוני המשתמש (תיקיית data) לא נמחקים בעדכון/הסרה.
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6B7E0C52-5C1D-4C3B-9A3E-0CA51FA17C01}
AppName=CashWatch
AppVersion={#AppVersion}
AppPublisher=CashWatch
DefaultDirName={localappdata}\CashWatch
DefaultGroupName=CashWatch
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\build
OutputBaseFilename=CashWatch-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile=..\windows\cashwatch.ico
UninstallDisplayIcon={app}\windows\cashwatch.ico
CloseApplications=no

[Languages]
Name: "he"; MessagesFile: "compiler:Languages\Hebrew.isl"

; קבצים מגרסה קודמת לא נשארים לצד החדשים. data לא נמחקת
[InstallDelete]
Type: filesandordirs; Name: "{app}\node_modules"; Check: IsInstalledCopy
Type: filesandordirs; Name: "{app}\src"; Check: IsInstalledCopy
Type: filesandordirs; Name: "{app}\web"; Check: IsInstalledCopy
Type: files; Name: "{app}\package-lock.json"; Check: IsInstalledCopy
Type: files; Name: "{app}\README.md"; Check: IsInstalledCopy
; אחרונה, כי הבדיקה נשענת עליה
Type: filesandordirs; Name: "{app}\windows"; Check: IsInstalledCopy

[Files]
Source: "..\windows\stop.ps1"; Flags: dontcopy
Source: "..\build\stage\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autodesktop}\CashWatch"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\windows\CashWatch.vbs"""; WorkingDir: "{app}\windows"; IconFilename: "{app}\windows\cashwatch.ico"
Name: "{userstartup}\CashWatch"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\windows\CashWatch.vbs"""; WorkingDir: "{app}\windows"; IconFilename: "{app}\windows\cashwatch.ico"
Name: "{group}\CashWatch"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\windows\CashWatch.vbs"""; WorkingDir: "{app}\windows"; IconFilename: "{app}\windows\cashwatch.ico"

[Tasks]
Name: "security"; Description: "פתח את הגדרות האבטחה כדי להגדיר סיסמת נעילה"; GroupDescription: "הגדרות התחלתיות:"; Flags: unchecked

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\windows\CashWatch.vbs"""; WorkingDir: "{app}\windows"; Description: "הפעל את CashWatch עכשיו"; Flags: postinstall nowait skipifsilent
Filename: "{sys}\wscript.exe"; Parameters: """{app}\windows\CashWatch.vbs""" /settings"; WorkingDir: "{app}\windows"; Description: "פתח את CashWatch בהגדרות האבטחה"; Flags: postinstall nowait skipifsilent unchecked; Tasks: security

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\windows\stop.ps1"" -Root ""{app}"""; Flags: runhidden; RunOnceId: "StopCashWatch"

[Code]
// runtime\node.exe קיים רק בהתקנה. כך תיקייה אחרת שנבחרה בטעות (למשל תיקיית קוד) לא נמחקת
function IsInstalledCopy: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\runtime\node.exe')) and FileExists(ExpandConstant('{app}\windows\CashWatch-Tray.ps1'));
end;

// עוצר את הגרסה שרצה לפני החלפת הקבצים. כישלון מוצג למשתמש, ושום קובץ לא מוחלף
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  if not DirExists(ExpandConstant('{app}')) then Exit;
  ExtractTemporaryFile('stop.ps1');
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\stop.ps1') + '" -Root "' + ExpandConstant('{app}') + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    Result := 'לא הצלחתי לסגור את CashWatch שפועל עכשיו. לחץ לחיצה ימנית על האייקון ליד השעון, בחר "יציאה" והפעל שוב את ההתקנה.';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usDone) and DirExists(ExpandConstant('{app}\data')) then
    MsgBox('תיקיית הנתונים נשארה במחשב כדי לשמור על הגיבויים והנתונים שלך:' + #13#10 + ExpandConstant('{app}\data') + #13#10#13#10 + 'אם אינך זקוק לה, אפשר למחוק אותה ידנית לאחר הסרת CashWatch.', mbInformation, MB_OK);
end;

// הערה: תיקיית data נוצרת בזמן ריצה ואינה חלק מ-[Files], ולכן אינה נמחקת בהסרה או בעדכון.
