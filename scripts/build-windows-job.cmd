@echo off
rem Build the shipped AnyCPU .NET Framework console helper; no installation.
"%SystemRoot%\Microsoft.NET\Framework\v4.0.30319\csc.exe" /nologo /target:exe /platform:anycpu /optimize+ /r:System.Web.Extensions.dll /out:"%~dp0..\bin\windows-job.exe" "%~dp0..\bin\WindowsJob.cs"
exit /b %ERRORLEVEL%
