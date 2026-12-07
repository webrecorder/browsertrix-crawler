#!/bin/bash
set -e

current_version=$(cat ytdlp-version.txt)
latest_version=$(\
    curl -s -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest \
    | jq '.tag_name' -r)

echo "current version: $current_version"
echo "latest version:  $latest_version"

if [ "$current_version" == "$latest_version" ]; then
    echo "ytdlp-version.txt is already up to date"
    exit 0
fi

latest_version_when_sorted=$(\
    printf "%s\n%s" "${latest_version}" "${current_version}" \
    | sort -V \
    | tail -n 1)

if [ "$latest_version_when_sorted" != "$latest_version" ]; then
    echo "current version is newer than latest version"
    exit 0
fi

release_http_status=$(\
    curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $GH_TOKEN" "https://api.github.com/repos/yt-dlp/yt-dlp/releases/tags/${latest_version}")

if [ "$release_http_status" != "200" ]; then
    echo "Release not found, Github API returned $release_http_status"
    exit 1
fi

echo "updating ytdlp-version.txt to $latest_version"

echo "$latest_version" > ytdlp-version.txt

git add ytdlp-version.txt
git commit --author "Github Actions Webrecorder <info@webrecorder.net>" -m "version: yt-dlp version to ${latest_version}"
git push
